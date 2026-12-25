import { lookup } from 'node:dns';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

/**
 * Reading a feed. The operator chose its address; where the feed redirects is the feed's choice, so a redirect to
 * another host never reaches into the bot's own network.
 */

const MAX_FEED_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 20_000;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Loopback, private, link-local, shared, multicast and reserved ranges. */
const internal = new BlockList();
for (const [network, prefix] of [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
] as const) {
    internal.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
    ['::', 128],
    ['::1', 128],
    ['64:ff9b::', 96],
    ['fc00::', 7],
    ['fe80::', 10],
    ['ff00::', 8],
] as const) {
    internal.addSubnet(network, prefix, 'ipv6');
}

/** An IPv4 address written as IPv6 (`::ffff:10.0.0.1`) is judged by the IPv4 ranges. */
export const isInternalAddress = (address: string): boolean =>
    internal.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');

/**
 * A resolver for the connection itself that refuses internal addresses: checked where the connection is made, so a
 * name can't answer one thing to a check and another to the request.
 */
export function publicOnly(resolve: typeof lookup = lookup): LookupFunction {
    return (hostname, options, callback) => {
        resolve(hostname, { ...options, all: true }, (error, addresses) => {
            if (error) return callback(error, []);
            if (addresses.some(({ address }) => isInternalAddress(address))) {
                return callback(new Error(`${hostname} is an internal address`), []);
            }
            if (options.all) return callback(null, addresses);
            callback(null, addresses[0]!.address, addresses[0]!.family);
        });
    };
}

function get(url: URL, signal: AbortSignal, guard?: LookupFunction): Promise<IncomingMessage> {
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const headers = { 'accept-encoding': 'identity', 'user-agent': 'hushgard-rss-bot' };
    return new Promise((resolve, reject) => {
        // No pooled connection: one opened for a configured feed was never checked.
        send(url, { agent: false, signal, headers, lookup: guard }, resolve).on('error', reject).end();
    });
}

async function read(response: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > MAX_FEED_BYTES) throw new Error('the feed is larger than 5 MB');
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
}

export async function fetchFeed(address: string, resolve: typeof lookup = lookup): Promise<string> {
    const configured = new URL(address);
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    let url = configured;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`not a web address: ${url.href}`);
        const elsewhere = url.hostname !== configured.hostname;
        // An address written as numbers is connected to without being resolved.
        const host = url.hostname.replace(/^\[|\]$/g, '');
        if (elsewhere && isIP(host) && isInternalAddress(host)) throw new Error(`${host} is an internal address`);
        const response = await get(url, signal, elsewhere ? publicOnly(resolve) : undefined);
        const { statusCode = 0, headers } = response;
        if (statusCode === 200) return read(response);
        response.destroy();
        if (!REDIRECTS.has(statusCode) || !headers.location) throw new Error(`the feed answered ${statusCode}`);
        url = new URL(headers.location, url);
    }
    throw new Error('the feed redirects too many times');
}
