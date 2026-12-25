import { beforeEach, describe, expect, it } from 'vitest';
import { setBotToken } from './token.js';
import { MemoryStore } from './store.js';
import { FakeNode, failure } from './testing/fakeNode.js';

let node: FakeNode;
let store: MemoryStore;

beforeEach(async () => {
    node = await FakeNode.create();
    store = new MemoryStore();
    await node.register(store);
});

const set = (botToken: string) => setBotToken({ store, botToken, fetch: node.fetch });

describe('setBotToken', () => {
    it('stores a token the node takes and keeps the identity', async () => {
        const before = (await store.load())!;
        node.botToken = 'hgbot_new';
        node.botName = 'Renamed';

        await expect(set('hgbot_new')).resolves.toEqual({ botId: node.botId, name: 'Renamed' });

        const after = (await store.load())!;
        expect(after).toMatchObject({ botToken: 'hgbot_new', name: 'Renamed' });
        expect(after.identity).toEqual(before.identity);
    });

    it('takes a token of a bot that waits for its endorsement', async () => {
        node.botToken = 'hgbot_new';
        node.botStatus = 'pending';

        await expect(set('hgbot_new')).resolves.toMatchObject({ botId: node.botId });
    });

    it('keeps the stored token when the node refuses the new one', async () => {
        await expect(set('hgbot_typo')).rejects.toMatchObject({
            status: 401,
            message: expect.stringContaining('newest one') as string,
        });

        expect((await store.load())!.botToken).toBe('hgbot_test');
    });

    it('passes on other refusals', async () => {
        node.scripted.push(() => failure(423, 'license_read_only'));

        await expect(set('hgbot_new')).rejects.toMatchObject({ code: 'license_read_only' });
    });

    it('refuses the token of another bot', async () => {
        const other = await FakeNode.create();
        other.botToken = 'hgbot_other';
        await other.register();

        await expect(setBotToken({ store, botToken: 'hgbot_other', fetch: other.fetch })).rejects.toMatchObject({
            code: 'store_in_use',
        });
        expect((await store.load())!.botToken).toBe('hgbot_test');
    });

    it('refuses when the bot has another key by now', async () => {
        await node.register();

        await expect(set(node.botToken)).rejects.toMatchObject({ code: 'not_registered' });
    });

    it('needs a registered bot', async () => {
        await expect(setBotToken({ store: new MemoryStore(), botToken: 'x', fetch: node.fetch })).rejects.toMatchObject(
            { code: 'not_registered' },
        );
    });
});
