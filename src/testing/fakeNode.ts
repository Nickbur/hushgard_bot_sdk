import { randomUUID } from 'node:crypto';
import {
    encryptMessage,
    generateIdentity,
    generateRoomKey,
    initCrypto,
    keyScope,
    openMessage,
    publicIdentity,
    sealKeyTo,
    signRoomKey,
    type Identity,
    type PublicIdentity,
    type RoomKeyStatement,
} from '@nickbur/hushgard-crypto';
import {
    rosterEntryHash,
    signRosterEntry,
    type RosterOp,
    type SignedRosterEntry,
} from '@nickbur/hushgard-crypto/roster';
import { registerBot, type Registered } from '../register.js';
import { MemoryStore, type BotStore } from '../store.js';
import type { BotStatus, ChatMember, ServedKeys, NodeEvent, WireMessage } from '../types.js';

/**
 * A node for tests: the bot API and the object storage behind one `fetch`, with people who sign rosters, make keys
 * and send messages with the real cryptography library.
 */

export const NODE_URL = 'https://node.example.test';
const STORAGE_URL = 'https://storage.example.test';

export interface Person extends Identity {
    name: string;
}

interface FakeChat {
    id: string;
    type: 'group' | 'channel';
    members: ChatMember[];
    roster: SignedRosterEntry[];
    keyVersion: number;
    rotationDue: boolean;
    keys: Map<number, { raw: string; statement: RoomKeyStatement }>;
    /** The versions sealed to the bot. */
    botKeys: ServedKeys['keys'];
    messages: WireMessage[];
}

export interface FakeRequest {
    method: string;
    path: string;
    body: Record<string, unknown> | null;
    query: URLSearchParams;
}

type Scripted = (request: FakeRequest) => Response | null;

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

export const failure = (status: number, code: string, headers: Record<string, string> = {}): Response =>
    json({ code, message: code }, status, headers);

export class FakeNode {
    readonly orgId = randomUUID();
    readonly botId = randomUUID();
    botName = 'Deploy';
    botStatus: BotStatus = 'active';
    registrationToken = 'hgreg_test';
    botToken = 'hgbot_test';
    botKey: PublicIdentity | null = null;
    commands: unknown[] = [];
    readonly identities = new Map<string, PublicIdentity>();
    readonly chats = new Map<string, FakeChat>();
    readonly objects = new Map<string, Uint8Array>();
    readonly requests: FakeRequest[] = [];
    events: NodeEvent[] = [];
    gap = false;
    /** Answers a test puts in front of the normal ones; null lets a request through. */
    readonly scripted: Scripted[] = [];
    private cursor = 0;
    private wake: (() => void)[] = [];

    static async create(): Promise<FakeNode> {
        await initCrypto();
        return new FakeNode();
    }

    person(name: string): Person {
        const identity = generateIdentity(randomUUID());
        this.identities.set(identity.publicKeyId, publicIdentity(identity));
        return { ...identity, name };
    }

    /** A registered bot in a store, ready for `Bot.connect`. */
    async register(store: BotStore = new MemoryStore()): Promise<{ store: BotStore; registered: Registered }> {
        const registered = await registerBot({
            nodeUrl: NODE_URL,
            registrationToken: this.registrationToken,
            store,
            fetch: this.fetch,
        });
        return { store, registered };
    }

    private async entry(chat: FakeChat, actor: Person, body: RosterOp): Promise<void> {
        const last = chat.roster.at(-1);
        const signed = await signRosterEntry(
            {
                chatId: chat.id,
                seq: chat.roster.length + 1,
                prev: last ? rosterEntryHash(last) : '',
                actor: actor.userId,
                actorKeyId: actor.publicKeyId,
                at: new Date().toISOString(),
                body,
            },
            actor,
        );
        chat.roster.push(signed);
    }

    /** A signed change of the chat that needs no other bookkeeping, such as a role. */
    async change(chatId: string, actor: Person, body: RosterOp): Promise<void> {
        await this.entry(this.chats.get(chatId)!, actor, body);
    }

    private head(chat: FakeChat): string {
        return rosterEntryHash(chat.roster.at(-1)!);
    }

    private sealForBot(chat: FakeChat, version: number): void {
        if (!this.botKey || !chat.members.some((m) => m.userId === this.botId)) return;
        const { raw, statement } = chat.keys.get(version)!;
        chat.botKeys.push({
            version,
            wrappedKey: sealKeyTo(raw, this.botKey, keyScope('chat', chat.id, version)),
            keyPublicKeyId: this.botKey.publicKeyId,
            statement,
        });
    }

    private makeKey(chat: FakeChat, maker: Person): void {
        chat.keyVersion += 1;
        chat.rotationDue = false;
        const raw = generateRoomKey();
        const statement = signRoomKey(raw, keyScope('chat', chat.id, chat.keyVersion), maker, this.head(chat));
        chat.keys.set(chat.keyVersion, { raw, statement });
        this.sealForBot(chat, chat.keyVersion);
    }

    /** A group the owner creates with these people and, unless told otherwise, the bot. */
    async chat(
        owner: Person,
        people: Person[] = [],
        { bot = true, type = 'group' }: { bot?: boolean; type?: 'group' | 'channel' } = {},
    ): Promise<string> {
        const chat: FakeChat = {
            id: randomUUID(),
            type,
            members: [{ userId: owner.userId, role: 'owner', bot: false, name: owner.name }],
            roster: [],
            keyVersion: 0,
            rotationDue: false,
            keys: new Map(),
            botKeys: [],
            messages: [],
        };
        for (const p of people) chat.members.push({ userId: p.userId, role: 'member', bot: false, name: p.name });
        await this.entry(chat, owner, {
            op: 'create',
            type,
            members: chat.members.map((m) => ({ userId: m.userId, role: m.role as 'owner' | 'member' })),
        });
        this.chats.set(chat.id, chat);
        this.makeKey(chat, owner);
        if (bot) await this.addBot(chat.id, owner);
        return chat.id;
    }

    async addBot(chatId: string, by: Person): Promise<void> {
        const chat = this.chats.get(chatId)!;
        chat.members.push({ userId: this.botId, role: 'member', bot: true, name: this.botName });
        await this.entry(chat, by, { op: 'add', userIds: [this.botId], services: [this.botId] });
        for (const version of chat.keys.keys()) this.sealForBot(chat, version);
    }

    async remove(chatId: string, userId: string, by: Person): Promise<void> {
        const chat = this.chats.get(chatId)!;
        chat.members = chat.members.filter((m) => m.userId !== userId);
        await this.entry(chat, by, { op: 'remove', userId });
        chat.rotationDue = true;
    }

    rotate(chatId: string, maker: Person): void {
        this.makeKey(this.chats.get(chatId)!, maker);
    }

    emit(type: string, chatId: string, data: Record<string, unknown>): void {
        this.cursor += 1;
        this.events.push({ cursor: this.cursor, type, chatId, createdAt: new Date().toISOString(), data });
        for (const wake of this.wake.splice(0)) wake();
    }

    /** A person's message, stored and announced. */
    say(
        chatId: string,
        author: Person,
        payload: Record<string, unknown>,
        options: {
            kind?: string;
            threadParentId?: string;
            createdAt?: string;
            version?: number;
            silent?: boolean;
        } = {},
    ): WireMessage {
        const chat = this.chats.get(chatId)!;
        const version = options.version ?? chat.keyVersion;
        const id = randomUUID();
        const at = { scope: keyScope('chat', chatId, version), messageId: id, authorId: author.userId };
        const message: WireMessage = {
            id,
            chatId,
            seq: chat.messages.length + 1,
            threadParentId: options.threadParentId ?? null,
            authorId: author.userId,
            encryptData: encryptMessage(payload, chat.keys.get(version)!.raw, at, author),
            kind: options.kind ?? 'text',
            edited: false,
            deleted: false,
            createdAt: options.createdAt ?? new Date().toISOString(),
        };
        chat.messages.push(message);
        if (!options.silent) this.emit('message.new', chatId, { ...message });
        return message;
    }

    command(chatId: string, author: Person, command: string, args = '', threadParentId?: string): WireMessage {
        const payload = { botId: this.botId, command, args, sentAt: new Date().toISOString() };
        return this.say(chatId, author, payload, { kind: 'bot_command', threadParentId });
    }

    click(chatId: string, author: Person, messageId: string, actionId: string, value: string | null): WireMessage {
        const payload = { botId: this.botId, messageId, actionId, value, sentAt: new Date().toISOString() };
        return this.say(chatId, author, payload, { kind: 'bot_action' });
    }

    /** What the bot wrote, as a member reads it. */
    read(chatId: string, message: WireMessage, version?: number): Record<string, unknown> {
        const chat = this.chats.get(chatId)!;
        const sent = JSON.parse(message.encryptData!) as { e: number };
        const e = version ?? sent.e;
        const at = { scope: keyScope('chat', chatId, e), messageId: message.id, authorId: this.botId };
        return openMessage<Record<string, unknown>>(message.encryptData!, chat.keys.get(e)!.raw, at).payload;
    }

    botMessages(chatId: string): WireMessage[] {
        return this.chats.get(chatId)!.messages.filter((m) => m.authorId === this.botId);
    }

    readonly fetch = (async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.origin === STORAGE_URL) return this.storage(url, init);
        const request: FakeRequest = {
            method: init.method ?? 'GET',
            path: url.pathname.replace('/v1/bot', ''),
            body: init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : null,
            query: url.searchParams,
        };
        this.requests.push(request);
        for (const script of this.scripted) {
            const answer = script(request);
            if (answer) return answer;
        }
        const headers = new Headers(init.headers);
        if (!request.path.startsWith('/regist') && headers.get('authorization') !== `Bot ${this.botToken}`) {
            return failure(401, 'invalid_bot_token');
        }
        return this.route(request, init.signal ?? undefined);
    }) as typeof fetch;

    private storage(url: URL, init: RequestInit): Response {
        const key = decodeURIComponent(url.pathname.slice(1));
        if (init.method === 'PUT') {
            this.objects.set(key, new Uint8Array(init.body as Uint8Array));
            return new Response(null, { status: 200 });
        }
        const found = this.objects.get(key);
        return found ? new Response(new Uint8Array(found)) : new Response(null, { status: 404 });
    }

    private async nextEvents(cursor: number, now: boolean, signal?: AbortSignal): Promise<Response> {
        const page = () => {
            const events = this.events.filter((e) => e.cursor > cursor);
            const gap = this.gap;
            this.gap = false;
            return { events, gap, cursor: events.at(-1)?.cursor ?? (gap ? this.cursor : cursor) };
        };
        if (!now && !this.gap && !this.events.some((e) => e.cursor > cursor)) {
            await new Promise<void>((resolve, reject) => {
                this.wake.push(resolve);
                signal?.addEventListener('abort', () => reject(signal.reason as Error));
            });
        }
        return json(page());
    }

    private messagesPage(chat: FakeChat, query: URLSearchParams): WireMessage[] {
        const limit = Number(query.get('limit') ?? 50);
        const after = chat.messages.find((m) => m.id === query.get('after'));
        if (after) return chat.messages.filter((m) => m.seq > after.seq).slice(0, limit);
        return chat.messages.slice(-limit);
    }

    private async route({ method, path, body, query }: FakeRequest, signal?: AbortSignal): Promise<Response> {
        const [, head, id, sub, last] = path.split('/');
        if (path === '/registration') {
            if (body!.token !== this.registrationToken) return failure(401, 'invalid_registration_token');
            return json({ botId: this.botId, orgId: this.orgId, name: this.botName, expiresAt: '2030-01-01' });
        }
        if (path === '/register') {
            const key = body!.identity as Omit<PublicIdentity, 'userId'>;
            this.botKey = { userId: this.botId, ...key };
            this.identities.set(key.publicKeyId, this.botKey);
            return json({ botId: this.botId, botToken: this.botToken }, 201);
        }
        if (path === '/me') {
            const key = this.botKey && { identity: this.botKey };
            const bot = { botId: this.botId, name: this.botName, status: this.botStatus, key };
            return json({ orgId: this.orgId, bot });
        }
        if (path === '/commands') {
            this.commands = body!.commands as unknown[];
            return new Response(null, { status: 204 });
        }
        if (path === '/identities') {
            const ids = query.get('ids')!.split(',');
            return json({ identities: ids.flatMap((i) => this.identities.get(i) ?? []) });
        }
        // Everything of a chat is for an endorsed bot only.
        if (this.botStatus !== 'active') return failure(403, 'bot_not_active');
        if (path === '/events') {
            return this.nextEvents(Number(query.get('cursor')), query.get('timeout') === '0', signal);
        }
        if (head === 'uploads') return this.uploads(id!, body);
        if (head !== 'chats') return failure(404, 'not_found');
        if (!id) return json({ chats: [...this.chats.values()].map((c) => this.view(c)) });
        const chat = this.chats.get(id);
        if (!chat?.members.some((m) => m.userId === this.botId)) return failure(403, 'not_a_member');
        if (!sub) return json({ ...this.view(chat), members: chat.members });
        if (sub === 'keys') {
            return json({ version: chat.keyVersion, rotationDue: chat.rotationDue, keys: chat.botKeys });
        }
        if (sub === 'roster') {
            const after = Number(query.get('after'));
            return json({ entries: chat.roster.filter((e) => e.entry.seq > after) });
        }
        if (method === 'GET') return json({ messages: this.messagesPage(chat, query) });
        if (method === 'POST') return this.store(chat, body!);
        const message = chat.messages.find((m) => m.id === last);
        if (!message) return failure(404, 'message_not_found');
        if (method === 'DELETE') {
            chat.messages = chat.messages.filter((m) => m !== message);
            return new Response(null, { status: 204 });
        }
        Object.assign(message, { encryptData: body!.encryptData, edited: true });
        return json(message);
    }

    private view(chat: FakeChat) {
        const { id, type, keyVersion, rotationDue } = chat;
        return { id, type, name: 'Ops', topic: null, archived: false, keyVersion, keyRotationDue: rotationDue };
    }

    private store(chat: FakeChat, body: Record<string, unknown>): Response {
        if (chat.rotationDue) return failure(409, 'key_rotation_due');
        const version = (JSON.parse(body.encryptData as string) as { e: number }).e;
        if (version !== chat.keyVersion) return failure(409, 'stale_key_version');
        const known = chat.messages.find((m) => m.id === body.id);
        if (known) return json(known, 201);
        const message: WireMessage = {
            id: body.id as string,
            chatId: chat.id,
            seq: chat.messages.length + 1,
            threadParentId: (body.threadParentId as string | undefined) ?? null,
            authorId: this.botId,
            encryptData: body.encryptData as string,
            kind: body.kind as string,
            edited: false,
            deleted: false,
            createdAt: new Date().toISOString(),
        };
        chat.messages.push(message);
        return json(message, 201);
    }

    private uploads(route: string, body: Record<string, unknown> | null): Response {
        if (route === 'presign') {
            const objectKey = `${body!.chatId as string}/${this.botId}/${randomUUID()}`;
            return json({ objectKey, putUrl: `${STORAGE_URL}/${encodeURIComponent(objectKey)}` }, 201);
        }
        if (route === 'presign-batch') {
            const keys = body!.keys as { key: string }[];
            const urls = keys.map(({ key }) => [key, `${STORAGE_URL}/${encodeURIComponent(key)}`]);
            return json({ urls: Object.fromEntries(urls) });
        }
        const key = decodeURIComponent(route);
        return json({ getUrl: `${STORAGE_URL}/${encodeURIComponent(key)}` });
    }
}
