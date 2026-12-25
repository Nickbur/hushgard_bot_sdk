import { beforeEach, describe, expect, it } from 'vitest';
import { sealKeyTo, keyScope, generateRoomKey } from '@nickbur/hushgard-crypto';
import { BotApi } from './api.js';
import { Rooms, type KeyRejected } from './rooms.js';
import { MemoryStore, StateKeeper } from './store.js';
import { FakeNode, NODE_URL, failure, type Person } from './testing/fakeNode.js';
import { KeyDirectory, pinOnFirstUse } from './trust.js';

let node: FakeNode;
let owner: Person;
let member: Person;
let chatId: string;
let rooms: Rooms;
let keeper: StateKeeper;
const rejected: KeyRejected[] = [];

beforeEach(async () => {
    node = await FakeNode.create();
    owner = node.person('Olena');
    member = node.person('Mark');
    const store = new MemoryStore();
    await node.register(store);
    chatId = await node.chat(owner, [member]);
    rejected.length = 0;

    keeper = new StateKeeper((await store.load())!, store);
    const api = new BotApi({ baseUrl: `${NODE_URL}/v1/bot`, token: () => node.botToken, fetch: node.fetch });
    const directory = new KeyDirectory({
        fetch: (ids) => api.identities(ids),
        keeper,
        verifier: pinOnFirstUse,
        listed: new Set(),
        onKeyChange: () => undefined,
    });
    rooms = new Rooms({
        api,
        keeper,
        directory,
        identity: keeper.state.identity,
        onKeyRejected: (r) => rejected.push(r),
    });
});

const rosterReads = () => node.requests.filter((r) => r.path.endsWith('/roster')).length;

describe('the signed member log', () => {
    it('is verified, kept, and only extended', async () => {
        const state = await rooms.sync(chatId);

        expect(state!.members.map((m) => m.userId)).toEqual([owner.userId, member.userId, node.botId]);
        expect(keeper.state.chats[chatId]!.roster).toHaveLength(2);

        await node.remove(chatId, member.userId, owner);
        rooms.markStale(chatId);
        await expect(rooms.member(chatId, member.userId)).resolves.toBeNull();
        expect(keeper.state.chats[chatId]!.roster).toHaveLength(3);
    });

    it('is read again only when it may have moved or lacks the member', async () => {
        await rooms.sync(chatId);
        const reads = rosterReads();

        await expect(rooms.member(chatId, owner.userId)).resolves.toMatchObject({ role: 'owner' });
        expect(rosterReads()).toBe(reads);

        await rooms.member(chatId, owner.userId, true);
        await rooms.member(chatId, 'stranger');
        expect(rosterReads()).toBe(reads + 2);
    });

    it('comes in pages', async () => {
        for (let i = 0; i < 510; i += 1) {
            const role = i % 2 ? 'member' : 'moderator';
            await node.change(chatId, owner, { op: 'role', userId: member.userId, role });
        }

        await rooms.sync(chatId);

        expect(keeper.state.chats[chatId]!.roster).toHaveLength(512);
    });

    it('is refused when an entry does not verify', async () => {
        const chat = node.chats.get(chatId)!;
        chat.roster[1] = { ...chat.roster[1]!, sig: chat.roster[0]!.sig };

        await expect(rooms.sync(chatId)).rejects.toMatchObject({ code: 'chat_unverified' });
    });

    it('is read again after a read that failed', async () => {
        await rooms.sync(chatId);
        await node.remove(chatId, member.userId, owner);
        rooms.markStale(chatId);
        let failing = 1;
        node.scripted.push((r) => (r.path.endsWith('/roster') && failing-- > 0 ? failure(500, 'boom') : null));

        await expect(rooms.member(chatId, member.userId)).rejects.toMatchObject({ code: 'boom' });
        await expect(rooms.member(chatId, member.userId)).resolves.toBeNull();
    });

    it('is nothing for a chat without one', async () => {
        node.chats.get(chatId)!.roster = [];

        await expect(rooms.sync(chatId)).resolves.toBeNull();
        await expect(rooms.member(chatId, owner.userId)).resolves.toBeNull();
    });
});

describe('room keys', () => {
    it('are held once their statement verifies', async () => {
        node.rotate(chatId, member);

        const raw = node.chats.get(chatId)!.keys.get(2)!.raw;
        await expect(rooms.key(chatId, 2)).resolves.toBe(raw);
        await expect(rooms.key(chatId, 9)).resolves.toBeNull();
        await expect(rooms.writingKey(chatId)).resolves.toEqual({
            version: 2,
            key: raw,
            scope: keyScope('chat', chatId, 2),
        });
        expect(keeper.state.chats[chatId]!.keyVersion).toBe(2);
    });

    it('are due when someone added after the key was made is removed again', async () => {
        const late = node.person('Late');
        await node.change(chatId, owner, { op: 'add', userIds: [late.userId] });
        await node.change(chatId, owner, { op: 'remove', userId: late.userId });

        // The node keeps quiet: no rotation flag, only the signed log tells.
        await expect(rooms.writingKey(chatId)).rejects.toMatchObject({ code: 'key_rotation_due' });
    });

    it('made by a service are refused', async () => {
        const service = node.person('Other bot');
        await node.change(chatId, owner, { op: 'add', userIds: [service.userId], services: [service.userId] });
        node.rotate(chatId, service);

        await expect(rooms.key(chatId, 2)).resolves.toBeNull();
        expect(rejected).toEqual([{ chatId, version: 2, reason: 'its maker is a service, which makes no keys' }]);
    });

    it('are written under the newest one held, whatever the node calls the newest', async () => {
        node.rotate(chatId, owner);
        node.chats.get(chatId)!.keyVersion = 1;

        await expect(rooms.writingKey(chatId)).resolves.toMatchObject({ version: 2 });
    });

    it('are refused and reported once when they do not check out', async () => {
        const chat = node.chats.get(chatId)!;
        const [sealed] = chat.botKeys;
        const otherKey = sealKeyTo(generateRoomKey(), node.botKey!, keyScope('chat', chatId, 1));
        chat.botKeys = [
            { ...sealed!, wrappedKey: otherKey },
            { ...sealed!, version: 2, wrappedKey: 'AAAA' },
            { ...sealed!, version: 3, keyPublicKeyId: 'another identity' },
        ];

        await expect(rooms.key(chatId, 1)).resolves.toBeNull();
        await expect(rooms.key(chatId, 2)).resolves.toBeNull();

        expect(rejected).toEqual([
            { chatId, version: 1, reason: 'its statement does not verify' },
            { chatId, version: 2, reason: 'it does not open with the bot key' },
        ]);
    });

    it('of an unknown maker or of an unknown log head are refused', async () => {
        const chat = node.chats.get(chatId)!;
        const [sealed] = chat.botKeys;
        chat.botKeys = [{ ...sealed!, statement: { ...sealed!.statement, k: 'f'.repeat(64) } }];

        await expect(rooms.key(chatId, 1)).resolves.toBeNull();

        expect(rejected[0]!.reason).toBe("its maker's key is unknown or not trusted");
    });

    it('that are due are asked for without writing anything under the old key', async () => {
        await node.remove(chatId, member.userId, owner);

        await expect(rooms.writingKey(chatId)).rejects.toMatchObject({ code: 'key_rotation_due' });

        const [post] = node.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/messages'));
        expect(post).toBeDefined();
        expect(node.botMessages(chatId)).toEqual([]);
    });

    it('report a node that fails while asking', async () => {
        await node.remove(chatId, member.userId, owner);
        node.scripted.push((r) => (r.method === 'POST' ? failure(423, 'license_read_only') : null));

        await expect(rooms.writingKey(chatId)).rejects.toMatchObject({ code: 'license_read_only' });
    });

    it('are forgotten with their chat', async () => {
        await rooms.writingKey(chatId);
        rooms.forget(chatId);
        node.chats.get(chatId)!.botKeys = [];

        await expect(rooms.writingKey(chatId)).rejects.toMatchObject({ code: 'key_unavailable' });
    });
});
