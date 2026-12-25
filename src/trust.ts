import { verifyIdentityBinding, type PublicIdentity } from '@nickbur/hushgard-crypto';
import type { StateKeeper } from './store.js';

/**
 * Whose keys the bot believes. The node relays every identity, so a key is checked here before any signature by
 * it counts: it must be bound to its owner, and a person seen before must still use a key already trusted.
 */

export interface KeyVerifier {
    /**
     * May `identity` be trusted for its owner? Asked once per new key; `known` lists the key ids already trusted
     * for that owner. A verifier that asks the central key directory (key transparency) plugs in here.
     */
    accept(identity: PublicIdentity, known: readonly string[]): boolean | Promise<boolean>;
}

/** The default: trust what is seen first, refuse a different key afterwards until the operator trusts it. */
export const pinOnFirstUse: KeyVerifier = {
    accept: (identity, known) => known.length === 0 || known.includes(identity.publicKeyId),
};

export interface KeyChange {
    userId: string;
    /** The key that was refused. */
    publicKeyId: string;
    /** The key ids trusted for that person. */
    trusted: string[];
}

/** The most ids the node answers in one request. */
const BATCH = 50;
const KEY_ID = /^[0-9a-f]{64}$/;

export interface KeyDirectoryOptions {
    fetch: (publicKeyIds: string[]) => Promise<PublicIdentity[]>;
    keeper: StateKeeper;
    verifier: KeyVerifier;
    /** People whose keys the operator listed: only those count, and the verifier is never asked about them. */
    listed: ReadonlySet<string>;
    onKeyChange: (change: KeyChange) => void;
}

export class KeyDirectory {
    private readonly options: KeyDirectoryOptions;
    /** A key id is a hash of the keys, so what it names never changes. */
    private readonly cache = new Map<string, PublicIdentity>();
    private readonly reported = new Set<string>();
    private judging: Promise<unknown> = Promise.resolve();

    constructor(options: KeyDirectoryOptions) {
        this.options = options;
    }

    /** The trusted identities behind `publicKeyIds`; one that is unknown or refused is absent. */
    async lookup(publicKeyIds: string[]): Promise<Map<string, PublicIdentity>> {
        const ids = [...new Set(publicKeyIds)].filter((id) => KEY_ID.test(id));
        await this.load(ids.filter((id) => !this.cache.has(id)));
        const found = ids.flatMap((id) => this.cache.get(id) ?? []);
        // One judgement at a time: two first sights of a person at once would pin both keys.
        const judge = () => this.filterTrusted(found);
        const run = this.judging.then(judge, judge);
        this.judging = run;
        return run;
    }

    async identity(publicKeyId: string): Promise<PublicIdentity | null> {
        return (await this.lookup([publicKeyId])).get(publicKeyId) ?? null;
    }

    /** Trust a key by hand, after comparing its fingerprint with its owner. */
    async trust(userId: string, publicKeyId: string): Promise<void> {
        const { pins } = this.options.keeper.state;
        if (!pins[userId]?.includes(publicKeyId)) pins[userId] = [...(pins[userId] ?? []), publicKeyId];
        await this.options.keeper.save();
    }

    private async load(ids: string[]): Promise<void> {
        for (let at = 0; at < ids.length; at += BATCH) {
            const asked = new Set(ids.slice(at, at + BATCH));
            for (const identity of await this.options.fetch([...asked])) {
                // Only what was asked for, and only when its id really is the hash of its keys.
                if (asked.has(identity.publicKeyId) && verifyIdentityBinding(identity)) {
                    this.cache.set(identity.publicKeyId, identity);
                }
            }
        }
    }

    private async filterTrusted(identities: PublicIdentity[]): Promise<Map<string, PublicIdentity>> {
        const { keeper, verifier, listed } = this.options;
        const { pins } = keeper.state;
        const trusted = new Map<string, PublicIdentity>();
        let changed = false;
        for (const identity of identities) {
            const { userId, publicKeyId } = identity;
            // Grows as keys of this batch are taken, so a second key of a new person is judged as a change.
            const known = [...(pins[userId] ?? [])];
            if (known.includes(publicKeyId)) {
                trusted.set(publicKeyId, identity);
            } else if (!listed.has(userId) && (await verifier.accept(identity, known))) {
                pins[userId] = [...known, publicKeyId];
                trusted.set(publicKeyId, identity);
                changed = true;
            } else {
                this.report({ userId, publicKeyId, trusted: known });
            }
        }
        if (changed) await keeper.save();
        return trusted;
    }

    private report(change: KeyChange): void {
        if (this.reported.has(change.publicKeyId)) return;
        this.reported.add(change.publicKeyId);
        this.options.onKeyChange(change);
    }
}
