import { describe, expect, it } from 'vitest';
import { BotApi, apiBase } from './api.js';
import { HushgardApiError, HushgardBotError } from './errors.js';

describe('apiBase', () => {
    it.each([
        ['https://node.example.com', 'https://node.example.com/v1/bot'],
        ['https://example.com/chat/', 'https://example.com/chat/v1/bot'],
        ['http://localhost:3000', 'http://localhost:3000/v1/bot'],
        ['http://node.test', 'http://node.test/v1/bot'],
    ])('accepts %s', (address, base) => {
        expect(apiBase(address)).toBe(base);
    });

    it('refuses plain HTTP to another machine unless allowed', () => {
        expect(() => apiBase('http://node.example.com')).toThrow(HushgardBotError);
        expect(apiBase('http://node.example.com', true)).toBe('http://node.example.com/v1/bot');
    });

    it.each(['node.example.com', 'ftp://node.example.com'])('refuses %s', (address) => {
        expect(() => apiBase(address, true)).toThrow(HushgardBotError);
    });
});

describe('BotApi', () => {
    function api(status: number, body: unknown) {
        const urls: string[] = [];
        const client = new BotApi({
            baseUrl: 'https://node.test/v1/bot',
            token: () => 't',
            fetch: ((url: URL, init: RequestInit) => {
                urls.push(`${init.method} ${url.pathname}${url.search}`);
                return Promise.resolve(new Response(JSON.stringify(body), { status }));
            }) as typeof fetch,
        });
        return { client, urls };
    }

    it('encodes ids and keys in the path', async () => {
        const { client, urls } = api(200, { getUrl: 'u', identities: [] });

        await client.downloadUrl('chat/user/object');
        await client.messages('c 1', { after: 'm', scope: 'all' });
        await client.identities(['a', 'b']);

        expect(urls).toEqual([
            'GET /v1/bot/uploads/chat%2Fuser%2Fobject/url',
            'GET /v1/bot/chats/c%201/messages?after=m&scope=all',
            'GET /v1/bot/identities?ids=a%2Cb',
        ]);
    });

    it('says what to do when the bot is not active', async () => {
        const { client } = api(403, { code: 'bot_not_active', message: 'Not active' });

        const refusal = await client.chats().catch((e: unknown) => e);

        expect(refusal).toMatchObject({ code: 'bot_not_active', cause: expect.any(HushgardApiError) as object });
        expect((refusal as Error).message).toContain('admin has to endorse');
    });

    it('passes other refusals on as they are', async () => {
        const { client } = api(403, { code: 'not_a_member', message: 'No' });

        await expect(client.chat('c')).rejects.toBeInstanceOf(HushgardApiError);
    });
});
