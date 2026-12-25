import { beforeEach, describe, expect, it } from 'vitest';
import { encryptMessage, keyScope, signEd25519 } from '@nickbur/hushgard-crypto';
import { BotApi } from './api.js';
import { openIncoming } from './incoming.js';
import { Rooms } from './rooms.js';
import { MemoryStore, StateKeeper } from './store.js';
import { FakeNode, NODE_URL, type Person } from './testing/fakeNode.js';
import { KeyDirectory, pinOnFirstUse } from './trust.js';
import type { WireMessage } from './types.js';

let node: FakeNode;
let owner: Person;
let chatId: string;
let open: (wire: WireMessage) => ReturnType<typeof openIncoming>;

beforeEach(async () => {
    node = await FakeNode.create();
    owner = node.person('Olena');
    const store = new MemoryStore();
    await node.register(store);
    chatId = await node.chat(owner);

    const keeper = new StateKeeper((await store.load())!, store);
    const api = new BotApi({ baseUrl: `${NODE_URL}/v1/bot`, token: () => node.botToken, fetch: node.fetch });
    const directory = new KeyDirectory({
        fetch: (ids) => api.identities(ids),
        keeper,
        verifier: pinOnFirstUse,
        listed: new Set(),
        onKeyChange: () => undefined,
    });
    const rooms = new Rooms({
        api,
        keeper,
        directory,
        identity: keeper.state.identity,
        onKeyRejected: () => undefined,
    });
    open = (wire) => openIncoming(wire, wire.encryptData!, rooms, directory);
});

const say = () => node.say(chatId, owner, { text: 'hi' }, { silent: true });

function alter(wire: WireMessage, change: Record<string, unknown>): WireMessage {
    return { ...wire, encryptData: JSON.stringify({ ...(JSON.parse(wire.encryptData!) as object), ...change }) };
}

describe('openIncoming', () => {
    it('gives a verified message and its raw payload', async () => {
        await expect(open(say())).resolves.toMatchObject({
            status: 'ok',
            payload: { text: 'hi' },
            message: { text: 'hi', author: { userId: owner.userId, role: 'owner', isBot: false } },
        });
    });

    it('waits for a key version it does not have', async () => {
        await expect(open(alter(say(), { e: 7 }))).resolves.toEqual({ status: 'waiting' });
    });

    it('refuses a message without a key version', async () => {
        await expect(open(alter(say(), { e: undefined }))).resolves.toEqual({
            status: 'rejected',
            reason: 'malformed',
        });
    });

    it('refuses one moved to another message id', async () => {
        await expect(open({ ...say(), id: 'another' })).resolves.toEqual({
            status: 'rejected',
            reason: 'undecryptable',
        });
    });

    it('refuses one signed with a key nobody published', async () => {
        const stranger = { ...node.person('x'), userId: owner.userId };
        const at = { scope: keyScope('chat', chatId, 1), messageId: 'm', authorId: owner.userId };
        const raw = node.chats.get(chatId)!.keys.get(1)!.raw;
        node.identities.delete(stranger.publicKeyId);
        const wire = { ...say(), id: 'm', encryptData: encryptMessage({ text: 'x' }, raw, at, stranger) };

        await expect(open(wire)).resolves.toEqual({ status: 'rejected', reason: 'untrusted_key' });
    });

    it('refuses a signature that is not of this message', async () => {
        const forged = alter(say(), { s: signEd25519('something else', owner.ed25519Priv) });

        await expect(open(forged)).resolves.toEqual({ status: 'rejected', reason: 'bad_signature' });
    });
});
