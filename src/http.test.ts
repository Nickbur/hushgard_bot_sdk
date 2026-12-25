import { describe, expect, it, vi } from 'vitest';
import { HushgardApiError } from './errors.js';
import { Http, backoffMs, sleep, type RequestOptions } from './http.js';

const answer = (status: number, body = '{}', headers: Record<string, string> = {}) =>
    new Response(status === 204 ? null : body, { status, headers });

function client(...replies: (Response | Error)[]) {
    const waits: number[] = [];
    const send = vi.fn((_url: URL, _init: RequestInit) => {
        const next = replies.shift()!;
        return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    });
    const http = new Http({
        baseUrl: 'https://node.example.test/v1/bot',
        token: () => 'hgbot_x',
        fetch: send as unknown as typeof fetch,
        sleep: (ms) => {
            waits.push(ms);
            return Promise.resolve();
        },
    });
    const get = (options?: RequestOptions) => http.request('GET', '/me', options);
    return { http, send, waits, get };
}

describe('Http', () => {
    it('sends the token and the query, and reads JSON', async () => {
        const { send, http } = client(answer(200, '{"ok":true}'));

        await expect(http.request('GET', '/events', { query: { cursor: 3, after: undefined } })).resolves.toEqual({
            ok: true,
        });

        const [url, init] = send.mock.calls[0]!;
        expect(url.href).toBe('https://node.example.test/v1/bot/events?cursor=3');
        expect(init.headers).toMatchObject({ authorization: 'Bot hgbot_x' });
        expect(init.redirect).toBe('error');
    });

    it('gives nothing for an empty answer', async () => {
        const { http } = client(answer(204));

        await expect(http.request('DELETE', '/x')).resolves.toBeUndefined();
    });

    it("turns the node's refusal into an error with its code", async () => {
        const { get } = client(answer(403, '{"code":"not_a_member","message":"No"}'));

        await expect(get()).rejects.toEqual(
            expect.objectContaining({ status: 403, code: 'not_a_member', message: 'No' }),
        );
    });

    it('names a proxy error by its status', async () => {
        const { get } = client(answer(500, '<html>'));

        await expect(get()).rejects.toMatchObject({ code: 'http_500', message: 'The node answered 500' });
    });

    it('waits as long as the node asks when it limits or is busy', async () => {
        const { http, waits } = client(
            answer(429, '{}', { 'retry-after': '7' }),
            answer(503, '{}', { 'retry-after': '2' }),
            answer(429),
            answer(200),
        );

        await http.request('POST', '/chats/x/messages');

        expect(waits.slice(0, 2)).toEqual([7000, 2000]);
        expect(waits[2]).toBeGreaterThan(0);
    });

    it('caps a wait the node asks for, and ignores one it cannot read', async () => {
        const { get, waits } = client(
            answer(429, '{}', { 'retry-after': '86400' }),
            answer(429, '{}', { 'retry-after': 'Thu, 01 Jan 2026 00:00:00 GMT' }),
            answer(200),
        );

        await get();

        expect(waits[0]).toBe(300_000);
        expect(waits[1]).toBeLessThanOrEqual(2_000);
    });

    it('retries what is safe to repeat after a failure', async () => {
        const { get, send } = client(new TypeError('fetch failed'), answer(502), answer(200));

        await get();

        expect(send).toHaveBeenCalledTimes(3);
    });

    it('does not repeat a write that may have happened', async () => {
        const failed = client(new TypeError('fetch failed'));
        await expect(failed.http.request('POST', '/register')).rejects.toThrow('fetch failed');
        const gateway = client(answer(502));
        await expect(gateway.http.request('POST', '/register')).rejects.toBeInstanceOf(HushgardApiError);
        const busy = client(answer(503));
        await expect(busy.http.request('GET', '/me', { idempotent: false })).rejects.toBeInstanceOf(HushgardApiError);
    });

    it('gives up after five tries', async () => {
        const errors = client(...Array.from({ length: 5 }, () => new TypeError('fetch failed')));
        await expect(errors.get()).rejects.toThrow('fetch failed');
        expect(errors.send).toHaveBeenCalledTimes(5);

        const limited = client(...Array.from({ length: 5 }, () => answer(429)));
        await expect(limited.get()).rejects.toMatchObject({ status: 429 });
    });

    it('stops at once when aborted', async () => {
        const { get, send } = client(new Error('aborted'));
        const stop = new AbortController();
        stop.abort();

        await expect(get({ signal: stop.signal })).rejects.toThrow('aborted');
        expect(send).toHaveBeenCalledTimes(1);
    });
});

describe('waits', () => {
    it('grow and stay under the cap', () => {
        expect(backoffMs(0)).toBeLessThanOrEqual(1_000);
        expect(backoffMs(20)).toBeLessThanOrEqual(60_000);
        expect(backoffMs(20, 10_000)).toBeGreaterThanOrEqual(5_000);
    });

    it('can be cut short', async () => {
        const stop = new AbortController();
        stop.abort();

        await expect(sleep(1, stop.signal)).rejects.toThrow();
        await expect(sleep(1)).resolves.toBeUndefined();
    });
});
