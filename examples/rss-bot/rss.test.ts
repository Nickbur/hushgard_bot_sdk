import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Bot, HushgardBotError } from '@nickbur/hushgard-bot-sdk';
import { FakeNode, failure, type Person } from '../../src/testing/fakeNode.js';
import { parseFeed } from './feed.ts';
import { checkFeeds, formatItem, itemMessageId, rssConfig, setUpRssBot, watchFeeds, type RssConfig } from './rss.ts';

const rss = (...ids: string[]) =>
    `<rss version="2.0"><channel><title>News</title>${ids
        .map((id) => `<item><guid>${id}</guid><title>Title ${id}</title><link>https://example.com/${id}</link></item>`)
        .join('')}</channel></rss>`;

let node: FakeNode;
let owner: Person;
let bot: Bot;
let channelId: string;
let config: RssConfig;
let feed: string;
const reports: string[] = [];

beforeEach(async () => {
    node = await FakeNode.create();
    owner = node.person('Olena');
    const { store } = await node.register();
    channelId = await node.chat(owner, [], { type: 'channel' });
    bot = await Bot.connect({ store, fetch: node.fetch, keyWaitMs: 0 });
    feed = rss('1', '2');
    reports.length = 0;
    config = {
        channelId,
        feeds: ['https://example.com/feed'],
        intervalMs: 60_000,
        maxPerCheck: 3,
        fetchFeed: () => Promise.resolve(feed),
        report: (line) => reports.push(line),
    };
});

const posted = () => node.botMessages(channelId).map((m) => node.read(channelId, m).text as string);

describe('checkFeeds', () => {
    it('marks what a new feed already holds as seen, then posts only new items, oldest first', async () => {
        await checkFeeds(bot, config);
        expect(posted()).toEqual([]);

        feed = rss('4', '3', '2', '1');
        await checkFeeds(bot, config);
        await checkFeeds(bot, config);

        expect(posted()).toEqual([
            '**News**\n[Title 3](https://example.com/3)',
            '**News**\n[Title 4](https://example.com/4)',
        ]);
    });

    it('posts the newest of a flood and skips the rest', async () => {
        await checkFeeds(bot, config);

        feed = rss('7', '6', '5', '4', '3');
        await checkFeeds(bot, config);
        await checkFeeds(bot, config);

        expect(posted().map((t) => t.slice(10, 17))).toEqual(['Title 5', 'Title 6', 'Title 7']);
    });

    it('never posts again what a long feed still lists', async () => {
        feed = rss(...Array.from({ length: 1_200 }, (_, i) => `i${i}`));
        await checkFeeds(bot, config);
        await checkFeeds(bot, config);

        expect(posted()).toEqual([]);
    });

    it('keeps a bounded memory of what a feed no longer lists', async () => {
        feed = rss(...Array.from({ length: 1_100 }, (_, i) => `old${i}`));
        await checkFeeds(bot, config);

        feed = rss('new');
        await checkFeeds(bot, config);

        const seen = bot.data.get<Record<string, string[]>>('rss:seen')!;
        expect(seen[config.feeds[0]!]).toHaveLength(1_001);
    });

    it('cuts a huge title and leaves a huge link out', async () => {
        await checkFeeds(bot, config);
        const huge = 'x'.repeat(400_000);
        feed = `<rss><channel><title>News</title><item><guid>3</guid><title>${huge}</title>
            <link>https://example.com/${huge}</link></item></channel></rss>`;

        await checkFeeds(bot, config);

        expect(posted()).toEqual([`**News**\n${'x'.repeat(300)}...`]);
    });

    it('leaves out an item that is refused for what it holds, and goes on', async () => {
        await checkFeeds(bot, config);
        feed = rss('4', '3');
        const send = vi.spyOn(bot, 'send').mockRejectedValueOnce(new HushgardBotError('invalid_content', 'too long'));

        await checkFeeds(bot, config);
        await checkFeeds(bot, config);

        expect(send).toHaveBeenCalledTimes(2);
        expect(posted()).toEqual(['**News**\n[Title 4](https://example.com/4)']);
        expect(reports).toEqual(['warning: https://example.com/feed: an item was left out: too long']);
    });

    it('reports a feed that fails and an item it could not send, and tries both again', async () => {
        await checkFeeds(bot, config);
        feed = rss('3', '2');
        node.scripted.push((r) => (r.method === 'POST' ? failure(423, 'license_read_only') : null));
        await checkFeeds(bot, config);
        await checkFeeds(bot, { ...config, fetchFeed: () => Promise.reject(new Error('offline')) });

        expect(reports).toEqual([
            'warning: https://example.com/feed: license_read_only',
            'warning: https://example.com/feed: offline',
        ]);
        node.scripted.length = 0;
        await checkFeeds(bot, config);
        expect(posted()).toHaveLength(1);
    });

    it('stops for a bot that is not endorsed', async () => {
        await checkFeeds(bot, config);
        feed = rss('3');
        node.botStatus = 'pending';

        await expect(checkFeeds(bot, config)).rejects.toMatchObject({ code: 'bot_not_active' });
    });
});

describe('the bot', () => {
    it('lists its feeds on /feeds, in its own channel only', async () => {
        const other = await node.chat(owner);
        setUpRssBot(bot, config);
        const done = bot.start();

        node.command(other, owner, 'feeds');
        node.command(channelId, owner, 'feeds');

        await vi.waitFor(() => expect(posted()).toEqual(['- https://example.com/feed']));
        expect(node.botMessages(other)).toEqual([]);
        bot.stop();
        await done;
    });

    it('keeps checking until stopped', async () => {
        const stop = new AbortController();
        let checks = 0;
        const counting = {
            ...config,
            intervalMs: 5,
            fetchFeed: () => {
                if (++checks === 3) stop.abort();
                return Promise.resolve(feed);
            },
        };

        await watchFeeds(bot, counting, stop.signal);

        expect(checks).toBe(3);
    });
});

describe('parseFeed', () => {
    it('reads Atom with several links and typed titles', () => {
        const xml = `<feed><title type="text">Releases</title>
            <entry><id>tag:1</id><title>v1 &amp; more</title>
                <link rel="self" href="https://example.com/self"/><link rel="alternate" href="https://example.com/1"/>
            </entry>
            <entry><link href="https://example.com/2"/></entry></feed>`;

        expect(parseFeed(xml)).toEqual({
            title: 'Releases',
            items: [
                { id: 'tag:1', title: 'v1 & more', link: 'https://example.com/1' },
                { id: 'https://example.com/2', title: 'https://example.com/2', link: 'https://example.com/2' },
            ],
        });
    });

    it('reads RSS 1.0 and drops links that are not web addresses', () => {
        const xml = `<rdf:RDF><channel><title>Old</title></channel>
            <item><title>a</title><link>javascript:alert(1)</link></item>
            <item><title>b</title></item><item></item></rdf:RDF>`;

        expect(parseFeed(xml).items).toEqual([
            { id: 'javascript:alert(1)', title: 'a', link: null },
            { id: 'b', title: 'b', link: null },
        ]);
    });

    it('refuses what is not a feed', () => {
        expect(() => parseFeed('<html></html>')).toThrow('not an RSS');
    });
});

describe('posting format', () => {
    it('keeps a title from becoming markup and a link from being cut', () => {
        const item = { id: '1', title: '[x](y)', link: 'https://example.com/a_(b)' };

        expect(formatItem('', item)).toBe('[\\[x\\]\\(y\\)](https://example.com/a_%28b%29)');
        expect(formatItem('F', { ...item, link: null })).toBe('**F**\n\\[x\\]\\(y\\)');
    });

    it('derives a stable UUID per item', () => {
        const id = itemMessageId('c', 'u', '1');

        expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
        expect(itemMessageId('c', 'u', '1')).toBe(id);
        expect(itemMessageId('c', 'u', '2')).not.toBe(id);
    });
});

describe('rssConfig', () => {
    it('takes the settings from the environment', () => {
        const env = { HUSHGARD_CHANNEL_ID: 'c', RSS_FEEDS: 'https://a.example, https://b.example' };

        expect(rssConfig(env, () => undefined)).toMatchObject({
            channelId: 'c',
            feeds: ['https://a.example', 'https://b.example'],
            intervalMs: 300_000,
        });
        expect(() => rssConfig({}, () => undefined)).toThrow('HUSHGARD_CHANNEL_ID');
        expect(() => rssConfig({ ...env, RSS_INTERVAL_SECONDS: '5' }, () => undefined)).toThrow('at least 60');
    });
});
