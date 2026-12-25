import { beforeEach, describe, expect, it } from 'vitest';
import { fingerprint, registerBot } from './register.js';
import { MemoryStore } from './store.js';
import { FakeNode, NODE_URL, failure } from './testing/fakeNode.js';

let node: FakeNode;
let store: MemoryStore;

beforeEach(async () => {
    node = await FakeNode.create();
    store = new MemoryStore();
});

describe('registerBot', () => {
    it('makes an identity under the bot id and stores it with the token', async () => {
        const { registered } = await node.register(store);

        const state = (await store.load())!;
        expect(state).toMatchObject({ botId: node.botId, botToken: node.botToken, name: 'Deploy' });
        expect(state.identity.userId).toBe(node.botId);
        expect(node.botKey!.publicKeyId).toBe(registered.publicKeyId);
        expect(registered.fingerprint).toBe(fingerprint(registered.publicKeyId));
        expect(node.requests[1]!.body!.identity).not.toHaveProperty('userId');
    });

    it('keeps the identity when registering again', async () => {
        const first = (await node.register(store)).registered;
        const state = (await store.load())!;
        await store.save({ ...state, cursor: 7 });

        const second = (await node.register(store)).registered;

        expect(second.publicKeyId).toBe(first.publicKeyId);
        expect((await store.load())!.cursor).toBe(7);
    });

    it('starts the chats over with a new key, keeping the values of the program', async () => {
        const first = (await node.register(store)).registered;
        const state = (await store.load())!;
        state.data.posted = ['a'];
        state.cursor = 3;
        state.claimed = [{ id: 'deploy', sentAt: 1 }];
        state.handled = ['message'];
        state.chats.c = { roster: [], keyVersion: 4, lastMessageId: 'm', lastSeq: 9 };
        await store.save(state);

        const registered = await registerBot({
            nodeUrl: NODE_URL,
            registrationToken: node.registrationToken,
            store,
            newKey: true,
            fetch: node.fetch,
        });

        const after = (await store.load())!;
        expect(registered.publicKeyId).not.toBe(first.publicKeyId);
        const claimed = [{ id: 'deploy', sentAt: 1 }];
        expect(after).toMatchObject({ cursor: 3, claimed, handled: ['message'], data: { posted: ['a'] } });
        expect(after.chats.c).toEqual({ roster: [], keyVersion: 4, lastMessageId: null, lastSeq: 0 });
        expect(after.pins[node.botId]).toEqual([registered.publicKeyId]);
    });

    it.each([
        [true, failure(409, 'bot_key_revoked')],
        [false, failure(423, 'license_read_only')],
    ])('leaves a working store untouched when registering fails (new key: %s)', async (newKey, refusal) => {
        await node.register(store);
        const working = await store.load();
        node.scripted.push((r) => (r.path === '/register' ? refusal : null));

        const again = registerBot({
            nodeUrl: NODE_URL,
            registrationToken: node.registrationToken,
            store,
            newKey,
            fetch: node.fetch,
        });

        await expect(again).rejects.toBeDefined();
        await expect(store.load()).resolves.toEqual(working);
    });

    it('keeps the key of a first registration the node refused', async () => {
        node.scripted.push((r) => (r.path === '/register' ? failure(409, 'bot_key_revoked') : null));

        await expect(node.register(store)).rejects.toMatchObject({ code: 'bot_key_revoked' });

        expect(await store.load()).toMatchObject({ botToken: null });
    });

    it('does not overwrite the keys of another bot', async () => {
        await node.register(store);
        const other = await FakeNode.create();

        await expect(other.register(store)).rejects.toMatchObject({ code: 'store_in_use' });
    });

    it('refuses a dead token before making anything', async () => {
        node.scripted.push(() => failure(401, 'invalid_registration_token'));

        await expect(node.register(store)).rejects.toMatchObject({ code: 'invalid_registration_token' });
        expect(await store.load()).toBeNull();
    });
});

describe('fingerprint', () => {
    it('groups the key id in fours, as the app shows it', () => {
        expect(fingerprint('0123456789ab')).toBe('0123 4567 89ab');
        expect(fingerprint('')).toBe('');
    });
});
