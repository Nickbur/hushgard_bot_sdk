import { randomUUID } from 'node:crypto';
import { encryptMessage, initCrypto, type Identity } from '@nickbur/hushgard-crypto';
import type { RosterRole } from '@nickbur/hushgard-crypto/roster';
import { BotApi, apiBase, type MessagesQuery } from './api.js';
import {
    COMMANDS_MAX,
    COMMAND_NAME,
    COMMAND_TEXT_MAX,
    MAX_CIPHERTEXT,
    MAX_MENTIONS,
    actionAccepts,
    checkActions,
    parseActionPayload,
    parseCommandPayload,
} from './content.js';
import { HushgardApiError, HushgardBotError } from './errors.js';
import { downloadFile, uploadFile, type FileInput, type Transfer } from './files.js';
import { backoffMs, sleep as defaultSleep, type RequestOptions } from './http.js';
import { openIncoming, type RejectReason } from './incoming.js';
import { ChatLanes } from './lanes.js';
import { fingerprint } from './register.js';
import { Rooms, type WritingKey } from './rooms.js';
import { StateKeeper, chatRecord, type BotStore, type BotState } from './store.js';
import { checkToken } from './token.js';
import { KeyDirectory, pinOnFirstUse, type KeyChange, type KeyVerifier } from './trust.js';
import type {
    ActionSpec,
    AttachmentRef,
    BotStatus,
    ChatMember,
    ChatSummary,
    IncomingMessage,
    MessagePayload,
    NodeEvent,
    ReplyRef,
    WireMessage,
} from './types.js';

/** A keyed bot account: it reads and writes chats as a member whose keys live on this machine only. */

export interface Rejected {
    chatId: string;
    /** Absent when it is a key version that was refused. */
    messageId?: string;
    reason: RejectReason | 'key_rejected';
    detail?: string;
}

export interface BotOptions {
    store: BotStore;
    /** Replaces trust on first use, for example with a lookup in the central key directory. */
    verifier?: KeyVerifier;
    /**
     * Key ids the operator checked by hand, by user id. For these people no other key counts, whatever was pinned
     * before, and none is trusted on first use.
     */
    trustedKeys?: Record<string, string[]>;
    /** Commands and clicks sent longer ago than this are not run (they waited while the bot was off). */
    maxCommandAgeMs?: number;
    maxFileBytes?: number;
    /** How long a send waits for the members to make a chat's next key. */
    keyWaitMs?: number;
    pollSeconds?: number;
    /** A failed handler or a failed request of the event loop. Defaults to a process warning. */
    onError?: (error: unknown, context?: { chatId?: string; messageId?: string }) => void;
    /** Content the bot refused to act on. */
    onRejected?: (rejected: Rejected) => void;
    onKeyChange?: (change: KeyChange) => void;
    /**
     * Handle chats independently: each chat's events stay in order, a chat that fails or whose handler takes long
     * holds up no other, and the saved position moves only past what every chat before it has handled. Handlers
     * then run side by side for different chats.
     */
    perChat?: boolean;
    /** With `perChat`: a chat's event failed and will be tried again, or (`null`) went through after that. */
    onStalled?: (chatId: string, error: unknown) => void;
    /**
     * With `perChat`: how many events of one chat are held in memory, 500 unless said. What a chat that falls
     * further behind gets after that is read from the node again once it has worked those off.
     */
    chatBacklog?: number;
    fetch?: typeof fetch;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    allowInsecureHttp?: boolean;
}

export interface Content {
    text?: string;
    actions?: ActionSpec[];
    mentions?: string[];
    /** Uploaded and attached by the bot. */
    file?: FileInput;
    /** A file uploaded before with `upload`. */
    attachment?: AttachmentRef;
    /** The message this one answers, as the apps quote it. */
    replyTo?: ReplyRef;
    /** Makes the attached file a voice message. */
    voice?: { duration: number };
    /** Further fields of the encrypted payload, for a program with fields of its own, such as a bridge. */
    extra?: Record<string, unknown>;
}

export interface OutgoingContent extends Content {
    threadParentId?: string;
    /** Send again with the same id after a failure: the node stores it once. */
    id?: string;
    /** Fields the node reads in the clear beside the ciphertext, for routes that take some. Never content. */
    routing?: Record<string, string>;
}

export interface SentMessage {
    id: string;
    chatId: string;
    threadParentId: string | null;
}

export interface MessageRef {
    id: string;
    chatId: string;
}

export interface Sender {
    userId: string;
    role: RosterRole;
    name: string | null;
}

export interface CommandContext {
    chatId: string;
    command: string;
    args: string;
    user: Sender;
    /** Set when the command was typed in a thread. */
    threadParentId: string | null;
    reply(content: Content): Promise<SentMessage>;
}

export interface ActionContext {
    chatId: string;
    actionId: string;
    value: string | null;
    /** The bot's message whose button or menu was used. */
    messageId: string;
    user: Sender;
    /** Answer in the thread of that message. */
    reply(content: Content): Promise<SentMessage>;
    /** Replace the content of that message; buttons left out are gone. */
    update(content: Content): Promise<void>;
}

export interface CommandSpec {
    description: string;
    usage?: string;
}

type CommandHandler = (context: CommandContext) => void | Promise<void>;
type ActionHandler = (context: ActionContext) => void | Promise<void>;
type MessageHandler = (message: IncomingMessage) => void | Promise<void>;
type DeleteHandler = (ref: MessageRef) => void | Promise<void>;
type EventHandler = (event: NodeEvent) => void | Promise<void>;

const DEFAULT_COMMAND_AGE_MS = 10 * 60_000;
/** How far ahead of the bot's clock a sender's may be. */
const CLOCK_AHEAD_MS = 2 * 60_000;
/** How much longer than the window a decided command is remembered, should the bot's clock be set back. */
const CLAIM_MARGIN_MS = 5 * 60_000;
const DEFAULT_KEY_WAIT_MS = 60_000;
const DEFAULT_POLL_SECONDS = 25;
const DEFAULT_CHAT_BACKLOG = 500;
/** The node's largest page of messages. */
const MESSAGE_PAGE = 200;
const READABLE_KINDS = new Set(['text', 'media', 'voice', 'file', 'poll', 'location', 'bot_command', 'bot_action']);
const KEY_WAITS = new Set(['key_rotation_due', 'key_unavailable', 'stale_key_version']);

/** Worth trying the same event again later, as opposed to something that would fail the same way. */
function isTransient(error: unknown): boolean {
    if (error instanceof HushgardApiError) return error.status >= 500 || error.status === 429;
    if (!(error instanceof Error)) return false;
    // A failed request, a connection that dropped while answering, or a store that couldn't be written.
    const network = error instanceof TypeError && ['fetch failed', 'terminated'].includes(error.message);
    return network || error.name === 'TimeoutError' || 'syscall' in error;
}

/** The node serves this bot nothing until someone acts: the token was withdrawn, or its key is not endorsed. */
function isFatal(error: unknown): boolean {
    if (error instanceof HushgardApiError) return error.status === 401;
    return error instanceof HushgardBotError && error.code === 'bot_not_active';
}

const isKeyWait = (error: unknown): boolean =>
    (error instanceof HushgardApiError || error instanceof HushgardBotError) && KEY_WAITS.has(error.code);

/** What the node is told a message is, as the apps name it. */
function kindOf(attachment: AttachmentRef | undefined, voice: MessagePayload['voice']): string {
    if (!attachment) return 'text';
    if (voice) return 'voice';
    return attachment.mime.startsWith('image/') ? 'media' : 'file';
}

const warn = (error: unknown): void => {
    process.emitWarning(error instanceof Error ? error : new Error(String(error)));
};

export class Bot {
    private readonly options: BotOptions;
    private readonly api: BotApi;
    private readonly keeper: StateKeeper;
    private readonly directory: KeyDirectory;
    private readonly rooms: Rooms;
    private readonly commands = new Map<string, { spec: CommandSpec; handler: CommandHandler }>();
    private readonly actions = new Map<string, ActionHandler>();
    private readonly messageHandlers: MessageHandler[] = [];
    private readonly editHandlers: MessageHandler[] = [];
    private readonly deleteHandlers: DeleteHandler[] = [];
    private readonly eventHandlers: EventHandler[] = [];
    private running: AbortController | null = null;
    /** With `perChat`: the lanes of this run, the position read up to and what ended the run. */
    private lanes = new ChatLanes((cursor) => this.reached(cursor));
    private read = 0;
    private fatal: unknown = null;
    /** Chats whose newer events wait in the node's log rather than in memory. */
    private readonly behind = new Set<string>();

    private constructor(options: BotOptions, api: BotApi, keeper: StateKeeper) {
        this.options = options;
        this.api = api;
        this.keeper = keeper;
        this.directory = new KeyDirectory({
            fetch: (ids) => api.identities(ids),
            keeper,
            verifier: options.verifier ?? pinOnFirstUse,
            // The bot's own key is known to it, like those the operator listed.
            listed: new Set([keeper.state.botId, ...Object.keys(options.trustedKeys ?? {})]),
            onKeyChange: (change) => options.onKeyChange?.(change),
        });
        this.rooms = new Rooms({
            api,
            keeper,
            directory: this.directory,
            identity: keeper.state.identity,
            onKeyRejected: ({ chatId, version, reason }) =>
                options.onRejected?.({ chatId, reason: 'key_rejected', detail: `version ${version}: ${reason}` }),
        });
    }

    /** Load a registered bot from its store and check its token against the node. */
    static async connect(options: BotOptions): Promise<Bot> {
        const state = await options.store.load();
        if (!state?.botToken) {
            throw new HushgardBotError('not_registered', 'Register the bot first: hushgard-bot register');
        }
        await initCrypto();
        for (const [userId, ids] of Object.entries(options.trustedKeys ?? {})) state.pins[userId] = [...ids];
        const api = new BotApi({
            baseUrl: apiBase(state.nodeUrl, options.allowInsecureHttp),
            token: () => state.botToken,
            fetch: options.fetch,
            sleep: options.sleep,
        });
        const { bot, orgId } = await api.me();
        state.name = bot.name;
        state.orgId = orgId;
        const keeper = new StateKeeper(state, options.store);
        await keeper.save();
        return new Bot(options, api, keeper);
    }

    private get state(): BotState {
        return this.keeper.state;
    }

    private get identity(): Identity {
        return this.state.identity;
    }

    get id(): string {
        return this.state.botId;
    }

    get name(): string {
        return this.state.name;
    }

    /** What an admin compares when endorsing the bot in the app. */
    get fingerprint(): string {
        return fingerprint(this.identity.publicKeyId);
    }

    /** `pending` until an organization admin endorses the key; then `active`. */
    async status(): Promise<BotStatus> {
        return (await this.api.me()).bot.status;
    }

    /**
     * Use the new token an admin made, and keep it in the store. The node is asked with it first. After a refused
     * token has ended `start`, call this and start again.
     */
    async setToken(botToken: string): Promise<void> {
        const { bot } = await checkToken(this.state, botToken, this.options);
        this.state.botToken = botToken;
        this.state.name = bot.name;
        await this.keeper.save();
    }

    /** Register a slash command. The list is published to the node by `start`. */
    command(name: string, spec: CommandSpec, handler: CommandHandler): this {
        const fits =
            COMMAND_NAME.test(name) &&
            spec.description.length <= COMMAND_TEXT_MAX &&
            (spec.usage?.length ?? 0) <= COMMAND_TEXT_MAX;
        if (!fits) throw new HushgardBotError('invalid_content', `"${name}" is not a valid command`);
        if (this.commands.size >= COMMANDS_MAX && !this.commands.has(name)) {
            throw new HushgardBotError('invalid_content', 'A bot has at most 50 commands');
        }
        this.commands.set(name, { spec, handler });
        return this;
    }

    /** Handle clicks on buttons and menus with this action id. */
    action(actionId: string, handler: ActionHandler): this {
        this.actions.set(actionId, handler);
        return this;
    }

    onMessage(handler: MessageHandler): this {
        this.messageHandlers.push(handler);
        return this;
    }

    onEdit(handler: MessageHandler): this {
        this.editHandlers.push(handler);
        return this;
    }

    onDelete(handler: DeleteHandler): this {
        this.deleteHandlers.push(handler);
        return this;
    }

    /**
     * Every event of the node, after the SDK handled it: for what the SDK has no handler for. The event is not
     * acknowledged until the handler is done. Its data is the node's word, not verified like a message.
     */
    onEvent(handler: EventHandler): this {
        this.eventHandlers.push(handler);
        return this;
    }

    /** Call another route of the node's bot API with the bot's token; `path` starts with `/`, below `/v1/bot`. */
    request<T>(method: string, path: string, options?: RequestOptions): Promise<T> {
        return this.api.request<T>(method, path, options);
    }

    /** The bot program's own values, kept encrypted with the keys. */
    readonly data = {
        get: <T>(key: string): T | undefined => this.state.data[key] as T | undefined,
        set: (key: string, value: unknown): Promise<void> => {
            this.state.data[key] = value;
            return this.keeper.save();
        },
        delete: (key: string): Promise<void> => {
            delete this.state.data[key];
            return this.keeper.save();
        },
    };

    chats(): Promise<ChatSummary[]> {
        return this.api.chats();
    }

    /** The node's list of a chat's members. For permissions use the `role` a command or click carries. */
    async members(chatId: string): Promise<ChatMember[]> {
        return (await this.api.chat(chatId)).members;
    }

    /** Trust a person's new key after comparing its fingerprint with them. */
    trust(userId: string, publicKeyId: string): Promise<void> {
        return this.directory.trust(userId, publicKeyId);
    }

    private get transfer(): Transfer {
        return { api: this.api, fetch: this.options.fetch, maxBytes: this.options.maxFileBytes };
    }

    /** Encrypt and upload a file for a chat; send it within 7 days or the node deletes it. */
    upload(chatId: string, file: FileInput): Promise<AttachmentRef> {
        return uploadFile(this.transfer, chatId, file);
    }

    /** The checked, decrypted bytes of the file a message carries. */
    download(message: Pick<IncomingMessage, 'chatId' | 'keyVersion' | 'attachment'>): Promise<Uint8Array> {
        const { chatId, keyVersion, attachment } = message;
        if (!attachment) return Promise.reject(new HushgardBotError('invalid_content', 'The message has no file'));
        const roomKey = () => this.rooms.key(chatId, keyVersion);
        return downloadFile(this.transfer, attachment, { chatId, keyVersion, roomKey });
    }

    /** Run `write` under the chat's newest key, waiting while the members still have to make it. */
    private async underKey<T>(chatId: string, write: (key: WritingKey) => Promise<T>): Promise<T> {
        const deadline = Date.now() + (this.options.keyWaitMs ?? DEFAULT_KEY_WAIT_MS);
        for (let attempt = 0; ; attempt += 1) {
            try {
                return await write(await this.rooms.writingKey(chatId));
            } catch (error) {
                if (!isKeyWait(error) || Date.now() >= deadline) throw error;
                const wait = Math.min(backoffMs(attempt, 10_000), Math.max(deadline - Date.now(), 0));
                await (this.options.sleep ?? defaultSleep)(wait, this.running?.signal);
            }
        }
    }

    private async payloadOf(chatId: string, content: Content): Promise<MessagePayload> {
        const { text = '', actions, mentions, file, replyTo, voice, extra } = content;
        if (actions) checkActions(actions);
        if ((mentions?.length ?? 0) > MAX_MENTIONS) {
            throw new HushgardBotError('invalid_content', 'A message mentions at most 50 people');
        }
        const attachment = content.attachment ?? (file ? await this.upload(chatId, file) : undefined);
        if (!text && !attachment && !actions?.length && !extra) {
            throw new HushgardBotError('invalid_content', 'A message needs text, a file or a button');
        }
        return {
            // First, so a program's own fields can't stand in for the ones every app reads.
            ...extra,
            text,
            ...(replyTo ? { replyTo } : {}),
            ...(voice ? { voice } : {}),
            ...(attachment ? { attachment } : {}),
            ...(mentions?.length ? { mentions } : {}),
            ...(actions?.length ? { actions } : {}),
        };
    }

    private encrypt(payload: MessagePayload, key: WritingKey, messageId: string): string {
        const at = { scope: key.scope, messageId, authorId: this.id };
        const encryptData = encryptMessage(payload, key.key, at, this.identity);
        if (encryptData.length > MAX_CIPHERTEXT) {
            throw new HushgardBotError('invalid_content', 'The message is too long');
        }
        return encryptData;
    }

    async send(chatId: string, content: OutgoingContent): Promise<SentMessage> {
        const id = content.id ?? randomUUID();
        const threadParentId = content.threadParentId ?? null;
        const payload = await this.payloadOf(chatId, content);
        const { attachment, actions, mentions, voice } = payload;
        // Recorded before sending: after a lost answer or a crash the message may be there, buttons and all.
        this.keeper.rememberSent({ chatId, messageId: id, threadParentId, actions, attachment });
        await this.keeper.save();
        await this.underKey(chatId, (key) =>
            this.api.send(chatId, {
                ...content.routing,
                id,
                encryptData: this.encrypt(payload, key, id),
                kind: kindOf(attachment, voice),
                ...(threadParentId ? { threadParentId } : {}),
                ...(mentions ? { mentions } : {}),
                ...(attachment ? { attachmentKeys: [attachment.objectKey] } : {}),
            }),
        );
        return { id, chatId, threadParentId };
    }

    /** Answer in the thread of a message. */
    reply(message: Pick<IncomingMessage, 'chatId' | 'id' | 'threadParentId'>, content: Content): Promise<SentMessage> {
        return this.send(message.chatId, { ...content, threadParentId: message.threadParentId ?? message.id });
    }

    /** Replace the content of one of the bot's messages. A file it carried stays unless another is given. */
    async edit(message: MessageRef, content: Content): Promise<void> {
        const { chatId, id } = message;
        const record = this.keeper.sentMessage(id);
        const kept = content.file ? undefined : (content.attachment ?? record?.attachment);
        const payload = await this.payloadOf(chatId, { ...content, attachment: kept });
        const added = payload.attachment && payload.attachment.objectKey !== record?.attachment?.objectKey;
        await this.underKey(chatId, (key) =>
            this.api.edit(chatId, id, {
                encryptData: this.encrypt(payload, key, id),
                ...(payload.mentions ? { mentions: payload.mentions } : {}),
                ...(added ? { attachmentKeys: [payload.attachment!.objectKey] } : {}),
            }),
        );
        this.keeper.rememberSent({
            chatId,
            messageId: id,
            threadParentId: record?.threadParentId ?? null,
            actions: payload.actions,
            attachment: payload.attachment,
        });
        await this.keeper.save();
    }

    async delete(message: MessageRef): Promise<void> {
        await this.api.remove(message.chatId, message.id);
        this.keeper.forgetSent(message.id);
        await this.keeper.save();
    }

    private reject(wire: Pick<WireMessage, 'chatId' | 'id'>, reason: RejectReason): void {
        this.options.onRejected?.({ chatId: wire.chatId, messageId: wire.id, reason });
    }

    /** Verified messages of a chat, oldest first; what fails the check is left out and reported. */
    async history(chatId: string, query: MessagesQuery = {}): Promise<IncomingMessage[]> {
        const messages: IncomingMessage[] = [];
        for (const wire of await this.api.messages(chatId, query)) {
            if (!wire.encryptData || !READABLE_KINDS.has(wire.kind) || wire.kind.startsWith('bot_')) continue;
            // The bot's own messages are signed by its own key and pass the same checks.
            const opened = await openIncoming(wire, wire.encryptData, this.rooms, this.directory);
            if (opened.status === 'ok') messages.push(opened.message);
            else if (opened.status === 'rejected') this.reject(wire, opened.reason);
        }
        return messages;
    }

    private report(error: unknown, context?: { chatId?: string; messageId?: string }): void {
        (this.options.onError ?? warn)(error, context);
    }

    private async run<T>(handlers: ((value: T) => void | Promise<void>)[], value: T, ref: MessageRef): Promise<void> {
        for (const handler of handlers) {
            try {
                await handler(value);
            } catch (error) {
                this.report(error, { chatId: ref.chatId, messageId: ref.id });
            }
        }
    }

    private get commandAge(): number {
        return this.options.maxCommandAgeMs ?? DEFAULT_COMMAND_AGE_MS;
    }

    /**
     * Who gave a command or clicked, if they may: recent by the time they signed, a person, and a member by both the
     * signed log and the node's list (the node removes someone who left the organization without an entry).
     */
    private async sender(wire: WireMessage, message: IncomingMessage, sentAt: number): Promise<Sender | RejectReason> {
        const age = Date.now() - sentAt;
        if (age > this.commandAge || age < -CLOCK_AHEAD_MS || sentAt < this.state.claimedBefore) return 'stale';
        const member = await this.rooms.member(wire.chatId, message.author.userId, true);
        if (!member || member.service) return 'not_member';
        const listed = (await this.api.chat(wire.chatId)).members.find((m) => m.userId === member.userId);
        if (!listed || listed.bot) return 'not_member';
        return { userId: member.userId, role: member.role, name: listed.name };
    }

    /**
     * A command or click is decided once, run or refused, and the decision is saved before a handler starts: it
     * runs at most once.
     */
    private async claim(messageId: string, sentAt: number): Promise<void> {
        this.keeper.claim(messageId, sentAt, Date.now() - this.commandAge - CLAIM_MARGIN_MS);
        await this.keeper.save();
    }

    private async runCommand(wire: WireMessage, message: IncomingMessage, payload: unknown): Promise<void> {
        const command = parseCommandPayload(payload);
        if (!command) return this.reject(wire, 'malformed');
        if (command.botId !== this.id) return;
        const registered = this.commands.get(command.command);
        const user = registered ? await this.sender(wire, message, command.sentAt) : 'unknown_command';
        await this.claim(wire.id, command.sentAt);
        if (typeof user === 'string') return this.reject(wire, user);
        const { chatId, threadParentId } = wire;
        const context: CommandContext = {
            chatId,
            command: command.command,
            args: command.args,
            user,
            threadParentId,
            reply: (content) => this.send(chatId, { ...content, ...(threadParentId ? { threadParentId } : {}) }),
        };
        await this.run([registered!.handler], context, wire);
    }

    private async runAction(wire: WireMessage, message: IncomingMessage, payload: unknown): Promise<void> {
        const click = parseActionPayload(payload);
        if (!click) return this.reject(wire, 'malformed');
        if (click.botId !== this.id) return;
        const { chatId } = wire;
        const record = this.keeper.sentMessage(click.messageId);
        const spec = record?.chatId === chatId ? record.actions?.find((a) => a.id === click.actionId) : undefined;
        const handler = this.actions.get(click.actionId);
        // Only what the bot itself offered on that message.
        const offered = record && spec && handler && actionAccepts(spec, click.value);
        const user = offered ? await this.sender(wire, message, click.sentAt) : 'unknown_action';
        await this.claim(wire.id, click.sentAt);
        if (typeof user === 'string') return this.reject(wire, user);
        const target = { chatId, id: click.messageId };
        const context: ActionContext = {
            chatId,
            actionId: click.actionId,
            value: click.value,
            messageId: click.messageId,
            user,
            reply: (content) =>
                this.send(chatId, { ...content, threadParentId: record!.threadParentId ?? click.messageId }),
            update: (content) => this.edit(target, content),
        };
        await this.run([handler!], context, wire);
    }

    /** `waiting` when the message has to come again, once its key is sealed to the bot. */
    private async receive(wire: WireMessage, change: 'new' | 'edit'): Promise<'waiting' | void> {
        const { id, chatId, authorId, encryptData } = wire;
        if (authorId === this.id || !encryptData || !READABLE_KINDS.has(wire.kind)) return;
        const hidden = wire.kind === 'bot_command' || wire.kind === 'bot_action';
        if (change === 'new' && (hidden ? this.keeper.wasClaimed(id) : this.keeper.wasHandled(id))) return;
        if (change === 'edit' && hidden) return;
        const opened = await openIncoming(wire, encryptData, this.rooms, this.directory);
        if (opened.status === 'waiting') {
            this.keeper.wait(wire);
            await this.keeper.save();
            return 'waiting';
        }
        if (opened.status === 'rejected') {
            this.reject(wire, opened.reason);
            // A refused command stays refused, also if its author becomes trusted or a member later. Its time stays
            // unread, so the latest one it could still be accepted with is recorded.
            if (hidden) await this.claim(id, Date.now() + CLOCK_AHEAD_MS);
        } else if (wire.kind === 'bot_command') {
            await this.runCommand(wire, opened.message, opened.payload);
        } else if (wire.kind === 'bot_action') {
            await this.runAction(wire, opened.message, opened.payload);
        } else {
            const handlers = change === 'new' ? this.messageHandlers : this.editHandlers;
            await this.run(handlers, opened.message, wire);
        }
        if (change !== 'new') return;
        if (!hidden && !this.keeper.wasHandled(id)) this.keeper.markHandled(id);
        this.advance(chatId, wire);
        await this.keeper.save();
    }

    private advance(chatId: string, wire: Pick<WireMessage, 'id' | 'seq'>): void {
        const record = chatRecord(this.state, chatId);
        if (wire.seq <= record.lastSeq) return;
        record.lastSeq = wire.seq;
        record.lastMessageId = wire.id;
    }

    /** One event or message on its own: what would fail the same way again is reported and left behind. */
    private async isolate(job: () => Promise<void>, context: { chatId: string; messageId?: string }): Promise<void> {
        try {
            await job();
        } catch (error) {
            if (isTransient(error) || isFatal(error)) throw error;
            this.report(error, context);
        }
    }

    private async retryPending(chatId?: string): Promise<void> {
        const due = this.state.pending.filter((m) => !chatId || m.chatId === chatId);
        for (const wire of due) {
            let waits = false;
            // A transient failure is thrown on with the message still listed, and so is a crash in a handler.
            await this.isolate(
                async () => {
                    waits = (await this.receive(wire, 'new')) === 'waiting';
                },
                { chatId: wire.chatId, messageId: wire.id },
            );
            if (!waits) this.state.pending = this.state.pending.filter((m) => m.id !== wire.id);
        }
        if (due.length) await this.keeper.save();
    }

    private async forget(chatId: string): Promise<void> {
        this.rooms.forget(chatId);
        this.keeper.forgetChat(chatId);
        await this.keeper.save();
    }

    private async dispatch({ type, chatId, data }: NodeEvent): Promise<void> {
        const wire = data as unknown as WireMessage;
        switch (type) {
            case 'message.new':
            case 'message.edit':
                // A message that is gone, or of a chat the bot has left, is told by its id alone.
                if (wire.authorId) await this.receive(wire, type === 'message.new' ? 'new' : 'edit');
                return;
            case 'message.delete': {
                const ref = { chatId, id: wire.id };
                this.state.pending = this.state.pending.filter((m) => m.id !== wire.id);
                this.keeper.forgetSent(wire.id);
                await this.run(this.deleteHandlers, ref, ref);
                return this.keeper.save();
            }
            case 'chat.deleted':
                return this.forget(chatId);
            case 'members.removed':
                if (data.removed === this.id) return this.forget(chatId);
                this.rooms.markStale(chatId);
                return;
            case 'members.added':
            case 'members.updated':
            case 'chat.updated':
                this.rooms.markStale(chatId);
                return;
            case 'chat.created':
            case 'member.keyed':
            case 'keys.rotated':
                this.rooms.markStale(chatId);
                return this.retryPending(chatId);
        }
    }

    /** Events were dropped while the bot was away: read what each chat holds after the last handled message. */
    private async catchUp(): Promise<void> {
        for (const { id: chatId } of await this.api.chats()) {
            await this.isolate(() => this.catchUpChat(chatId), { chatId });
        }
        await this.keeper.save();
    }

    private async catchUpChat(chatId: string): Promise<void> {
        const record = chatRecord(this.state, chatId);
        this.rooms.markStale(chatId);
        if (!record.lastMessageId) {
            // A chat never read: what was said before is history, not news.
            const newest = (await this.api.messages(chatId, { scope: 'all', limit: 1 })).at(-1);
            if (newest) this.advance(chatId, newest);
            return;
        }
        for (;;) {
            const query = { after: record.lastMessageId, scope: 'all' as const, limit: MESSAGE_PAGE };
            const page = await this.api.messages(chatId, query);
            const before = record.lastSeq;
            for (const wire of page) {
                await this.isolate(
                    async () => {
                        await this.receive(wire, 'new');
                    },
                    { chatId, messageId: wire.id },
                );
                this.advance(chatId, wire);
            }
            if (page.length < MESSAGE_PAGE || record.lastSeq === before) return;
        }
    }

    private async publishCommands(): Promise<void> {
        const commands = [...this.commands].map(([command, { spec }]) => ({ command, ...spec }));
        try {
            await this.api.setCommands(commands);
        } catch (error) {
            if (error instanceof HushgardApiError && error.status === 401) throw error;
            this.report(error);
        }
    }

    private async handle(event: NodeEvent): Promise<void> {
        await this.dispatch(event);
        const about = { chatId: event.chatId, id: String(event.data.id ?? '') };
        await this.run(this.eventHandlers, event, about);
    }

    private async reached(cursor: number): Promise<void> {
        if (cursor <= this.state.cursor) return;
        this.state.cursor = cursor;
        await this.keeper.save().catch((error: unknown) => this.report(error));
    }

    private async poll(signal: AbortSignal): Promise<void> {
        if (this.options.perChat) return this.pollPerChat(signal);
        const page = await this.api.events(this.state.cursor, this.options.pollSeconds ?? DEFAULT_POLL_SECONDS, signal);
        if (page.gap) await this.catchUp();
        for (const event of page.events) {
            if (signal.aborted) return;
            // A transient or fatal failure is thrown on: the cursor stays, so the event comes again.
            await this.isolate(() => this.handle(event), { chatId: event.chatId });
            await this.reached(event.cursor);
        }
        await this.reached(page.cursor);
    }

    /** One job of a chat's lane, tried again for as long as it fails for a passing reason. */
    private async persist(chatId: string, job: () => Promise<void>, signal: AbortSignal): Promise<boolean> {
        const wait = this.options.sleep ?? defaultSleep;
        for (let failures = 0; !signal.aborted; failures += 1) {
            try {
                await this.isolate(job, { chatId });
                if (failures) this.options.onStalled?.(chatId, null);
                return true;
            } catch (error) {
                if (isFatal(error)) {
                    this.fatal = error;
                    this.running?.abort();
                    break;
                }
                this.options.onStalled?.(chatId, error);
                this.report(error, { chatId });
                await wait(backoffMs(failures), signal).catch(() => undefined);
            }
        }
        return false;
    }

    private queue(chatId: string, cursor: number, job: () => Promise<void>, signal: AbortSignal): void {
        this.lanes.add(chatId, cursor, () => this.persist(chatId, job, signal));
    }

    private async pollPerChat(signal: AbortSignal): Promise<void> {
        const page = await this.api.events(this.read, this.options.pollSeconds ?? DEFAULT_POLL_SECONDS, signal);
        if (page.gap) {
            // Held at the present position until every chat caught up, so a crash meanwhile finds the gap again.
            for (const { id } of await this.api.chats()) {
                this.queue(id, this.state.cursor, () => this.catchUpChat(id), signal);
            }
        }
        for (const event of page.events) this.enqueue(event, signal);
        this.read = Math.max(this.read, page.cursor);
        if (!this.lanes.size) await this.reached(this.read);
    }

    private enqueue(event: NodeEvent, signal: AbortSignal): void {
        const { chatId, cursor } = event;
        // The job catching the chat up gets to it.
        if (this.behind.has(chatId)) return;
        if (this.lanes.backlog(chatId) < (this.options.chatBacklog ?? DEFAULT_CHAT_BACKLOG)) {
            this.queue(chatId, cursor, () => this.handle(event), signal);
        } else {
            this.behind.add(chatId);
            this.queue(chatId, cursor, this.replay(chatId, cursor - 1, signal), signal);
        }
    }

    /** The chat's events from the node's log, after `from`, until none is left that the reader has passed. */
    private replay(chatId: string, from: number, signal: AbortSignal): () => Promise<void> {
        let at = from;
        return async () => {
            for (;;) {
                const page = await this.api.events(at, 0, signal);
                if (page.gap) await this.catchUpChat(chatId);
                let beyond = false;
                for (const event of page.events) {
                    // Newer than what the reader has seen: it queues that one itself.
                    beyond = event.cursor > this.read;
                    if (beyond) break;
                    if (event.chatId === chatId) await this.isolate(() => this.handle(event), { chatId });
                    at = event.cursor;
                }
                if (!beyond) at = Math.max(at, page.cursor);
                // Checked and cleared without a wait between, so no event falls between this job and the reader.
                if (beyond || !page.events.length || at >= this.read) break;
            }
            this.behind.delete(chatId);
        };
    }

    /**
     * Publish the commands, then handle events until `stop`. Resolves after `stop`. Rejects, without retrying, when
     * the node no longer takes the bot's token, or when the bot is not (or no longer) endorsed (`bot_not_active`):
     * what was not handled stays for the next start.
     */
    async start(): Promise<void> {
        if (this.running) throw new HushgardBotError('invalid_content', 'The bot is already running');
        const running = new AbortController();
        this.running = running;
        const { signal } = running;
        const wait = this.options.sleep ?? defaultSleep;
        this.lanes = new ChatLanes((cursor) => this.reached(cursor));
        this.read = this.state.cursor;
        this.fatal = null;
        this.behind.clear();
        try {
            await this.publishCommands();
            let failures = 0;
            let pendingChecked = false;
            while (!signal.aborted) {
                try {
                    if (!pendingChecked) {
                        if (this.options.perChat) {
                            for (const chatId of new Set(this.state.pending.map((m) => m.chatId))) {
                                this.queue(chatId, this.state.cursor, () => this.retryPending(chatId), signal);
                            }
                        } else {
                            await this.retryPending();
                        }
                        pendingChecked = true;
                    }
                    await this.poll(signal);
                    failures = 0;
                } catch (error) {
                    if (signal.aborted) break;
                    if (isFatal(error)) throw error;
                    this.report(error);
                    // An aborted wait is `stop`: the loop condition ends it.
                    await wait(backoffMs(failures), signal).catch(() => undefined);
                    failures += 1;
                }
            }
            // A lane met a refusal that ends the run. Lanes still waiting on a handler are not waited for.
            if (this.fatal) throw this.fatal;
        } catch (error) {
            running.abort();
            // With `perChat`, handlers can outlive a failed run, and a new bot reads the same store.
            if (this.options.perChat) this.keeper.retire();
            throw error;
        } finally {
            this.running = null;
        }
    }

    stop(): void {
        this.running?.abort();
    }
}
