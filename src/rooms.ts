import { randomUUID } from 'node:crypto';
import {
    encryptMessage,
    keyScope,
    openSealedKey,
    verifyRoomKey,
    type Identity,
    type PublicIdentity,
} from '@nickbur/hushgard-crypto';
import {
    extendsKnownHead,
    replayRoster,
    rosterEntryHash,
    type RosterMember,
    type RosterState,
    type SignedRosterEntry,
} from '@nickbur/hushgard-crypto/roster';
import type { BotApi } from './api.js';
import { HushgardApiError, HushgardBotError } from './errors.js';
import { chatRecord, type StateKeeper } from './store.js';
import type { KeyDirectory } from './trust.js';
import type { ServedKeys } from './types.js';

/**
 * The keys and members of each chat, taken from the node only after they pass the checks of PROTOCOL.md sections
 * 3.2 and 13: the signed member log must replay and extend what was verified before, and a room key counts only
 * with a statement by someone who was a member when it was made.
 */

export interface WritingKey {
    version: number;
    key: string;
    scope: string;
}

interface Roster {
    entries: SignedRosterEntry[];
    hashes: string[];
    state: RosterState;
}

interface HeldKey {
    key: string;
    /** The roster head its maker signed. */
    head: string;
}

export interface KeyRejected {
    chatId: string;
    version: number;
    reason: string;
}

export interface RoomsOptions {
    api: BotApi;
    keeper: StateKeeper;
    directory: KeyDirectory;
    identity: Identity;
    onKeyRejected: (rejected: KeyRejected) => void;
}

const PAGE = 500;

/** Who is a member after these verified entries, and whether as a service (the AI, a bot). */
function membersOf(entries: SignedRosterEntry[]): Map<string, boolean> {
    const members = new Map<string, boolean>();
    for (const { entry } of entries) {
        const { actor, body } = entry;
        if (body.op === 'create') {
            for (const m of body.members) members.set(m.userId, Boolean(body.services?.includes(m.userId)));
        } else if (body.op === 'add') {
            for (const userId of body.userIds) members.set(userId, Boolean(body.services?.includes(userId)));
        } else if (body.op === 'join') members.set(actor, false);
        else if (body.op === 'remove') members.delete(body.userId);
        else if (body.op === 'leave') members.delete(actor);
        else if (body.op === 'succeed') for (const userId of body.departed) members.delete(userId);
    }
    return members;
}

/** The entries that take someone out of a chat. */
const DEPARTURES = new Set(['remove', 'leave', 'succeed']);

export class Rooms {
    private readonly options: RoomsOptions;
    private readonly rosters = new Map<string, Roster>();
    private readonly keys = new Map<string, Map<number, HeldKey>>();
    /** Chats whose member log may have moved since it was read. */
    private readonly stale = new Set<string>();
    private readonly queues = new Map<string, Promise<unknown>>();
    /** Refused key versions already reported: each is read again with every send. */
    private readonly refused = new Set<string>();

    constructor(options: RoomsOptions) {
        this.options = options;
    }

    /** One job at a time for a chat: two readers must not extend the same log at once. */
    private queued<T>(chatId: string, job: () => Promise<T>): Promise<T> {
        const run = (this.queues.get(chatId) ?? Promise.resolve()).then(job, job);
        this.queues.set(chatId, run);
        return run;
    }

    markStale(chatId: string): void {
        this.stale.add(chatId);
    }

    forget(chatId: string): void {
        this.rosters.delete(chatId);
        this.keys.delete(chatId);
        this.stale.delete(chatId);
    }

    /** Bring the verified member log up to date (null: the chat has no log yet). */
    sync(chatId: string): Promise<RosterState | null> {
        return this.queued(chatId, async () => (await this.read(chatId))?.state ?? null);
    }

    /** The member's entry in the signed log, reading it again when it may have moved or lacks them. */
    async member(chatId: string, userId: string, fresh = false): Promise<RosterMember | null> {
        let state = this.rosters.get(chatId)?.state ?? null;
        const find = () => state?.members.find((m) => m.userId === userId) ?? null;
        if (fresh || this.stale.has(chatId) || !find()) state = await this.sync(chatId);
        return find();
    }

    private async fetchAfter(chatId: string, after: number): Promise<SignedRosterEntry[]> {
        const all: SignedRosterEntry[] = [];
        for (;;) {
            const { entries } = await this.options.api.roster(chatId, after + all.length, PAGE);
            all.push(...entries);
            if (entries.length < PAGE) return all;
        }
    }

    /** A read that fails leaves the chat stale: the members held may no longer be the members. */
    private async read(chatId: string): Promise<Roster | null> {
        try {
            return await this.readLog(chatId);
        } catch (error) {
            this.stale.add(chatId);
            throw error;
        }
    }

    private async readLog(chatId: string): Promise<Roster | null> {
        const { keeper, directory } = this.options;
        const record = chatRecord(keeper.state, chatId);
        const kept = record.roster;
        // Cleared before reading, so a change announced meanwhile is read again.
        this.stale.delete(chatId);
        // The last verified entry is asked for again: it must still be where it was.
        const fetched = await this.fetchAfter(chatId, Math.max(kept.length - 1, 0));
        const entries = [...kept.slice(0, -1), ...fetched];
        if (kept.length && !extendsKnownHead(entries, kept.length, rosterEntryHash(kept.at(-1)!))) {
            throw new HushgardBotError('chat_unverified', `The member log of chat ${chatId} was rewritten`);
        }
        if (!entries.length) return null;
        const cached = this.rosters.get(chatId);
        if (cached && cached.entries.length === entries.length) return cached;
        const keys = await directory.lookup(entries.map((e) => e.entry.actorKeyId));
        let state: RosterState;
        try {
            state = await replayRoster(entries, chatId, (id) => keys.get(id));
        } catch (error) {
            throw new HushgardBotError('chat_unverified', `The member log of chat ${chatId} failed the check`, {
                cause: error,
            });
        }
        const roster = { entries, hashes: entries.map(rosterEntryHash), state };
        this.rosters.set(chatId, roster);
        if (entries.length !== kept.length) {
            record.roster = entries;
            await keeper.save();
        }
        return roster;
    }

    /**
     * What `userId` was when the log ended at `head`: true a service, false a person, undefined no member. A head
     * the log doesn't have never counts.
     */
    private async serviceAt(chatId: string, userId: string, head: string): Promise<boolean | undefined> {
        let roster = this.rosters.get(chatId) ?? (await this.read(chatId));
        if (!roster?.hashes.includes(head)) roster = await this.read(chatId);
        const at = roster?.hashes.indexOf(head) ?? -1;
        return at < 0 ? undefined : membersOf(roster!.entries.slice(0, at + 1)).get(userId);
    }

    /**
     * Whether the verified log records anyone taken out after `head`. Someone added after a key was made holds it
     * too, so comparing the members then and now would miss them.
     */
    private leftSince(chatId: string, head: string): boolean {
        const roster = this.rosters.get(chatId)!;
        const later = roster.entries.slice(roster.hashes.indexOf(head) + 1);
        return later.some(({ entry }) => DEPARTURES.has(entry.body.op));
    }

    private async open(
        chatId: string,
        sealed: ServedKeys['keys'][number],
    ): Promise<{ key: string } | { reason: string }> {
        const { identity, directory } = this.options;
        const scope = keyScope('chat', chatId, sealed.version);
        let key: string;
        try {
            key = openSealedKey(sealed.wrappedKey, identity, scope);
        } catch {
            return { reason: 'it does not open with the bot key' };
        }
        const { statement } = sealed;
        const maker: PublicIdentity | null = await directory.identity(statement.k);
        if (!maker) return { reason: "its maker's key is unknown or not trusted" };
        if (!verifyRoomKey(statement, key, scope, maker)) return { reason: 'its statement does not verify' };
        const service = statement.h ? await this.serviceAt(chatId, statement.by, statement.h) : undefined;
        if (service === undefined) return { reason: 'its maker was not a member when it was made' };
        if (service) return { reason: 'its maker is a service, which makes no keys' };
        return { key };
    }

    /** Read the bot's sealed copies and hold every version that passes the checks. */
    private async readKeys(chatId: string): Promise<{ version: number; rotationDue: boolean }> {
        const { api, keeper, identity, onKeyRejected } = this.options;
        const served = await api.keys(chatId);
        const held = this.keys.get(chatId) ?? new Map<number, HeldKey>();
        this.keys.set(chatId, held);
        for (const sealed of served.keys) {
            if (held.has(sealed.version) || sealed.keyPublicKeyId !== identity.publicKeyId) continue;
            const opened = await this.open(chatId, sealed);
            if ('key' in opened) held.set(sealed.version, { key: opened.key, head: sealed.statement.h });
            else if (!this.refused.has(`${chatId}#${sealed.version}`)) {
                this.refused.add(`${chatId}#${sealed.version}`);
                onKeyRejected({ chatId, version: sealed.version, reason: opened.reason });
            }
        }
        const record = chatRecord(keeper.state, chatId);
        // Never under an older version than one served, seen before or held, whatever the node calls the newest.
        const version = Math.max(record.keyVersion, served.version, ...held.keys());
        if (version !== record.keyVersion) {
            record.keyVersion = version;
            await keeper.save();
        }
        return { version, rotationDue: served.rotationDue };
    }

    private heldKey(chatId: string, version: number): string | null {
        return this.keys.get(chatId)?.get(version)?.key ?? null;
    }

    /** The key of one version, asking the node when it isn't held (null: not sealed to the bot). */
    key(chatId: string, version: number): Promise<string | null> {
        return this.queued(chatId, async () => {
            if (!this.heldKey(chatId, version)) {
                await this.read(chatId);
                await this.readKeys(chatId);
            }
            return this.heldKey(chatId, version);
        });
    }

    /**
     * The node asks the members online for the next key when a bot tries to send while one is due. It refuses the
     * message itself, so an empty one is sent: nothing of the bot's goes under the key someone who left holds.
     */
    private async askForKey(chatId: string, key: string, version: number): Promise<void> {
        const { api, identity } = this.options;
        const id = randomUUID();
        const at = { scope: keyScope('chat', chatId, version), messageId: id, authorId: identity.userId };
        try {
            await api.send(chatId, { id, encryptData: encryptMessage({}, key, at, identity), kind: 'text' });
        } catch (error) {
            if (!(error instanceof HushgardApiError && error.status === 409)) throw error;
        }
    }

    /**
     * The newest key, the only one new content goes under. Refused while someone who holds it has left, by the
     * node's word or by the signed log.
     */
    writingKey(chatId: string): Promise<WritingKey> {
        return this.queued(chatId, async () => {
            if (!(await this.read(chatId))) {
                throw new HushgardBotError('chat_unverified', `Chat ${chatId} has no signed member log yet`);
            }
            const { version, rotationDue } = await this.readKeys(chatId);
            const held = this.keys.get(chatId)!.get(version);
            if (!held) throw new HushgardBotError('key_unavailable', `No key of chat ${chatId} is sealed to the bot`);
            if (rotationDue) await this.askForKey(chatId, held.key, version);
            if (rotationDue || this.leftSince(chatId, held.head)) {
                throw new HushgardBotError('key_rotation_due', `Chat ${chatId} waits for its next key`);
            }
            return { version, key: held.key, scope: keyScope('chat', chatId, version) };
        });
    }
}
