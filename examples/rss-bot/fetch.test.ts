import type { lookup, LookupAddress } from 'node:dns';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fetchFeed, isInternalAddress, publicOnly } from './fetch.ts';

let server: Server;
let base: string;
let port: number;

beforeAll(async () => {
    server = createServer((req, res) => {
        const url = new URL(req.url!, 'http://feeds.invalid');
        const to = url.searchParams.get('to');
        if (to) return res.writeHead(302, { location: to }).end();
        if (url.pathname === '/loop') return res.writeHead(301, { location: '/loop' }).end();
        if (url.pathname === '/large') return res.end('x'.repeat(6_000_000));
        if (url.pathname === '/gone') return res.writeHead(404).end();
        res.end(`feed for ${req.headers['user-agent']}`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
    base = `http://127.0.0.1:${port}`;
});

afterAll(() => {
    server.closeAllConnections();
    server.close();
});

/** A resolver that answers every name with these addresses. */
const resolving = (...addresses: string[]) =>
    ((_host: string, _options: unknown, callback: (error: null, found: LookupAddress[]) => void) =>
        callback(
            null,
            addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
        )) as unknown as typeof lookup;

const redirect = (to: string) => `${base}/?to=${encodeURIComponent(to)}`;

describe('fetchFeed', () => {
    it('reads the configured address, also an internal one, and follows it on its own host', async () => {
        await expect(fetchFeed(`${base}/feed`)).resolves.toBe('feed for hushgard-rss-bot');
        await expect(fetchFeed(redirect('/feed'))).resolves.toBe('feed for hushgard-rss-bot');
    });

    it.each([
        'http://127.0.0.2/admin',
        'http://10.0.0.1/',
        'http://169.254.169.254/latest/meta-data/',
        'http://[::1]/',
        'http://[::ffff:192.168.1.1]/',
    ])('does not follow a redirect to %s', async (to) => {
        await expect(fetchFeed(redirect(to))).rejects.toThrow('internal address');
    });

    it('does not follow a redirect to a name that resolves inside', async () => {
        await expect(fetchFeed(redirect(`http://localhost:${port}/feed`))).rejects.toThrow('internal address');
        const hidden = fetchFeed(redirect(`http://feeds.example:${port}/feed`), resolving('93.184.216.34', '10.1.2.3'));
        await expect(hidden).rejects.toThrow('internal address');
    });

    it('refuses other schemes, endless redirects, errors and large feeds', async () => {
        await expect(fetchFeed(redirect('file:///etc/passwd'))).rejects.toThrow('not a web address');
        await expect(fetchFeed(`${base}/loop`)).rejects.toThrow('too many times');
        await expect(fetchFeed(`${base}/gone`)).rejects.toThrow('404');
        await expect(fetchFeed(`${base}/large`)).rejects.toThrow('5 MB');
    });
});

describe('publicOnly', () => {
    const ask = (all: boolean, resolve: typeof lookup) =>
        new Promise((done, fail) => {
            publicOnly(resolve)('feeds.example', { all }, (error, address, family) =>
                error ? fail(error) : done(all ? address : [address, family]),
            );
        });

    it('passes public addresses on in the shape asked for', async () => {
        const resolve = resolving('93.184.216.34');

        await expect(ask(true, resolve)).resolves.toEqual([{ address: '93.184.216.34', family: 4 }]);
        await expect(ask(false, resolve)).resolves.toEqual(['93.184.216.34', 4]);
    });

    it('passes a failed lookup on', async () => {
        const broken = ((_h: string, _o: unknown, callback: (error: Error) => void) =>
            callback(new Error('ENOTFOUND'))) as unknown as typeof lookup;

        await expect(ask(true, broken)).rejects.toThrow('ENOTFOUND');
    });

    it('knows which addresses are inside', () => {
        const inside = ['0.0.0.0', '100.64.0.1', '172.31.0.1', '224.0.0.1', 'fd00::1', 'fe80::1', '::'];

        expect(inside.filter((a) => !isInternalAddress(a))).toEqual([]);
        expect(['8.8.8.8', '172.32.0.1', '2606:4700::1111'].filter(isInternalAddress)).toEqual([]);
    });
});
