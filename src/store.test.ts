import { describe, expect, it } from 'vitest';
import { generateIdentity, initCrypto } from '@nickbur/hushgard-crypto';
import { MAX_HANDLED, MAX_PENDING, MAX_SENT, MemoryStore, StateKeeper, chatRecord, newState } from './store.js';
import type { WireMessage } from './types.js';

async function fresh() {
    await initCrypto();
    const identity = generateIdentity('b');
    return newState({ nodeUrl: 'https://n.test', botId: 'b', orgId: 'o', identity });
}

describe('MemoryStore', () => {
    it('gives back a copy of what was saved', async () => {
        const state = await fresh();
        const store = new MemoryStore();
        await expect(store.load()).resolves.toBeNull();

        await store.save(state);
        state.cursor = 5;

        await expect(store.load()).resolves.toMatchObject({ cursor: 0 });
        await expect(new MemoryStore(state).load()).resolves.toMatchObject({ cursor: 5 });
    });
});

describe('newState', () => {
    it("trusts the bot's own key from the start", async () => {
        const state = await fresh();

        expect(state.pins.b).toEqual([state.identity.publicKeyId]);
    });
});

describe('StateKeeper', () => {
    it('writes one save at a time and goes on after a failed one', async () => {
        const writes: number[] = [];
        let fail = true;
        const keeper = new StateKeeper(await fresh(), {
            load: () => Promise.resolve(null),
            save: (state) => {
                if (fail) {
                    fail = false;
                    return Promise.reject(new Error('disk full'));
                }
                writes.push(state.cursor);
                return Promise.resolve();
            },
        });

        const first = keeper.save();
        const second = keeper.save();

        await expect(first).rejects.toThrow('disk full');
        await expect(second).resolves.toBeUndefined();
        expect(writes).toEqual([0]);
    });

    it('keeps a decided command however many messages follow, until it is too old to run', async () => {
        const keeper = new StateKeeper(await fresh(), new MemoryStore());
        keeper.claim('early', 1_000, 0);
        keeper.claim('early', 1_000, 0);
        keeper.claim('late', 5_000, 0);

        for (let i = 0; i <= MAX_HANDLED; i += 1) keeper.markHandled(`m${i}`);
        expect(keeper.state.claimed.map((c) => c.id)).toEqual(['early', 'late']);
        expect(keeper.state.claimedBefore).toBe(0);

        keeper.claim('next', 9_000, 2_000);

        expect(keeper.wasClaimed('early')).toBe(false);
        expect(keeper.wasClaimed('late')).toBe(true);
        expect(keeper.state.claimedBefore).toBe(2_000);
        keeper.claim('clock set back', 3_000, 1_000);
        expect(keeper.state.claimedBefore).toBe(2_000);
    });

    it('keeps the lists it grows bounded', async () => {
        const keeper = new StateKeeper(await fresh(), new MemoryStore());

        for (let i = 0; i <= MAX_HANDLED; i += 1) keeper.markHandled(`m${i}`);
        for (let i = 0; i <= MAX_SENT; i += 1) {
            keeper.rememberSent({ chatId: 'c', messageId: `s${i}`, threadParentId: null });
        }
        for (let i = 0; i <= MAX_PENDING; i += 1) keeper.wait({ id: `w${i}`, chatId: 'c' } as WireMessage);

        expect(keeper.state.handled).toHaveLength(MAX_HANDLED);
        expect(keeper.wasHandled('m0')).toBe(false);
        expect(keeper.sentMessage('s0')).toBeUndefined();
        expect(keeper.sentMessage(`s${MAX_SENT}`)).toBeDefined();
        expect(keeper.state.pending).toHaveLength(MAX_PENDING);
    });

    it('keeps what guards a chat against an older one when it forgets it', async () => {
        const keeper = new StateKeeper(await fresh(), new MemoryStore());
        Object.assign(chatRecord(keeper.state, 'c'), { keyVersion: 2, lastMessageId: 'm', lastSeq: 4 });
        keeper.rememberSent({ chatId: 'c', messageId: 's', threadParentId: null });
        keeper.wait({ id: 'w', chatId: 'c' } as WireMessage);
        keeper.wait({ id: 'x', chatId: 'other' } as WireMessage);

        keeper.forgetChat('c');

        expect(keeper.state.chats.c).toEqual({ roster: [], keyVersion: 2, lastMessageId: null, lastSeq: 0 });
        expect(keeper.state.sent).toEqual([]);
        expect(keeper.state.pending.map((m) => m.id)).toEqual(['x']);
    });
});
