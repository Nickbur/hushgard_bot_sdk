import type { Identity } from '@nickbur/hushgard-crypto';
import type { SignedRosterEntry } from '@nickbur/hushgard-crypto/roster';
import type { ActionSpec, AttachmentRef, WireMessage } from './types.js';

/** What the SDK keeps between runs. It holds the bot's private keys and token, so a store has to protect it. */

export interface ChatRecord {
    /** The signed member log as far as it was verified: a later log must extend it. */
    roster: SignedRosterEntry[];
    /** The newest key version ever served, so nothing is written under an older one. */
    keyVersion: number;
    /** The newest message handled, where catching up after a gap starts. */
    lastMessageId: string | null;
    lastSeq: number;
}

/** A message the bot wrote: what its buttons offered, and what an edit has to keep. */
export interface SentRecord {
    chatId: string;
    messageId: string;
    threadParentId: string | null;
    actions?: ActionSpec[];
    attachment?: AttachmentRef;
}

export interface BotState {
    version: 1;
    nodeUrl: string;
    botId: string;
    orgId: string;
    /** The name members see. */
    name: string;
    identity: Identity;
    botToken: string | null;
    /** The event stream position: everything up to it is handled. */
    cursor: number;
    /** The key ids trusted for each person or bot. */
    pins: Record<string, string[]>;
    chats: Record<string, ChatRecord>;
    sent: SentRecord[];
    /** Ids of messages already handled, so a repeated event delivers nothing twice. */
    handled: string[];
    /**
     * The commands and clicks already decided, with the time their sender signed. One too old to be accepted again
     * is dropped, never one for the sake of the list's length.
     */
    claimed: { id: string; sentAt: number }[];
    /** No command or click sent before this runs: ids of that age may have been dropped. */
    claimedBefore: number;
    /** Messages waiting for a key version nobody sealed to the bot yet. */
    pending: WireMessage[];
    /** The bot program's own values (`bot.data`). */
    data: Record<string, unknown>;
}

export interface BotStore {
    load(): Promise<BotState | null>;
    save(state: BotState): Promise<void>;
}

export const MAX_SENT = 2_000;
export const MAX_HANDLED = 5_000;
export const MAX_PENDING = 100;

export function newState(init: Pick<BotState, 'nodeUrl' | 'botId' | 'orgId' | 'identity'>): BotState {
    return {
        version: 1,
        ...init,
        name: '',
        botToken: null,
        cursor: 0,
        pins: { [init.botId]: [init.identity.publicKeyId] },
        chats: {},
        sent: [],
        handled: [],
        claimed: [],
        claimedBefore: 0,
        pending: [],
        data: {},
    };
}

export function chatRecord(state: BotState, chatId: string): ChatRecord {
    state.chats[chatId] ??= { roster: [], keyVersion: 0, lastMessageId: null, lastSeq: 0 };
    return state.chats[chatId];
}

/**
 * A chat the bot starts over in keeps what guards against an older one being served: the verified member log and the
 * newest key version. Only the place it read up to goes.
 */
export function startOver({ roster, keyVersion }: ChatRecord): ChatRecord {
    return { roster, keyVersion, lastMessageId: null, lastSeq: 0 };
}

/** Keeps nothing past the process: for tests and throwaway runs. */
export class MemoryStore implements BotStore {
    private state: BotState | null;

    constructor(state: BotState | null = null) {
        this.state = state;
    }

    load(): Promise<BotState | null> {
        return Promise.resolve(this.state && structuredClone(this.state));
    }

    save(state: BotState): Promise<void> {
        this.state = structuredClone(state);
        return Promise.resolve();
    }
}

/** The loaded state and the writes to its store, one at a time. */
export class StateKeeper {
    readonly state: BotState;
    private readonly store: BotStore;
    private writing: Promise<unknown> = Promise.resolve();
    private retired = false;

    constructor(state: BotState, store: BotStore) {
        this.state = state;
        this.store = store;
    }

    /** Write nothing more: another bot may take the store over while this one's handlers still run. */
    retire(): void {
        this.retired = true;
    }

    save(): Promise<void> {
        if (this.retired) return Promise.resolve();
        const write = () => this.store.save(this.state);
        const run = this.writing.then(write, write);
        this.writing = run;
        return run;
    }

    markHandled(messageId: string): void {
        const { handled } = this.state;
        handled.push(messageId);
        if (handled.length > MAX_HANDLED) handled.splice(0, handled.length - MAX_HANDLED);
    }

    wasHandled(messageId: string): boolean {
        return this.state.handled.includes(messageId);
    }

    /** Record a decided command or click, and drop those sent before `forgetBefore`. */
    claim(messageId: string, sentAt: number, forgetBefore: number): void {
        const kept = this.state.claimed.filter((c) => c.sentAt >= forgetBefore && c.id !== messageId);
        if (this.state.claimed.some((c) => c.sentAt < forgetBefore)) {
            this.state.claimedBefore = Math.max(this.state.claimedBefore, forgetBefore);
        }
        this.state.claimed = [...kept, { id: messageId, sentAt }];
    }

    wasClaimed(messageId: string): boolean {
        return this.state.claimed.some((c) => c.id === messageId);
    }

    rememberSent(record: SentRecord): void {
        const rest = this.state.sent.filter((s) => s.messageId !== record.messageId);
        this.state.sent = [...rest, record].slice(-MAX_SENT);
    }

    sentMessage(messageId: string): SentRecord | undefined {
        return this.state.sent.find((s) => s.messageId === messageId);
    }

    forgetSent(messageId: string): void {
        this.state.sent = this.state.sent.filter((s) => s.messageId !== messageId);
    }

    wait(message: WireMessage): void {
        const rest = this.state.pending.filter((m) => m.id !== message.id);
        this.state.pending = [...rest, message].slice(-MAX_PENDING);
    }

    /** The bot left the chat, or the node says it is gone: what was verified stays (`startOver`). */
    forgetChat(chatId: string): void {
        const record = this.state.chats[chatId];
        if (record) this.state.chats[chatId] = startOver(record);
        this.state.sent = this.state.sent.filter((s) => s.chatId !== chatId);
        this.state.pending = this.state.pending.filter((m) => m.chatId !== chatId);
    }
}
