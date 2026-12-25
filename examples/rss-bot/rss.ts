import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { escapeMarkdown, HushgardBotError, type Bot } from '@nickbur/hushgard-bot-sdk';
import { parseFeed, type Feed, type FeedItem } from './feed.ts';
import { fetchFeed } from './fetch.ts';

/** Posts what is new in a list of feeds into one channel. `/feeds` lists them. */

export interface RssConfig {
    channelId: string;
    feeds: string[];
    intervalMs: number;
    /** New items posted from one feed at a time, so a feed that was rebuilt can't flood the channel. */
    maxPerCheck: number;
    fetchFeed: (url: string) => Promise<string>;
    report: (message: string) => void;
}

const SEEN_KEY = 'rss:seen';
/** Ids remembered of items a feed no longer lists, in case they come back. */
const GONE_KEPT = 1_000;
const TITLE_MAX = 300;
const LINK_MAX = 2_000;

export function rssConfig(env: NodeJS.ProcessEnv, report: RssConfig['report']): RssConfig {
    const feeds = (env.RSS_FEEDS ?? '')
        .split(',')
        .map((url) => url.trim())
        .filter(Boolean);
    const channelId = env.HUSHGARD_CHANNEL_ID;
    if (!channelId || !feeds.length) throw new Error('Set HUSHGARD_CHANNEL_ID and RSS_FEEDS');
    const seconds = Number(env.RSS_INTERVAL_SECONDS ?? 300);
    if (!Number.isFinite(seconds) || seconds < 60) throw new Error('RSS_INTERVAL_SECONDS is at least 60');
    return { channelId, feeds, intervalMs: seconds * 1000, maxPerCheck: 10, fetchFeed, report };
}

/**
 * The message id of a feed item, the same on every run: an item posted just before a crash is sent again with the
 * same id, and the server keeps one.
 */
export function itemMessageId(channelId: string, url: string, itemId: string): string {
    const hex = createHash('sha256')
        .update(JSON.stringify([channelId, url, itemId]))
        .digest('hex');
    // Shaped as a version 8 (custom) UUID.
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** A feed decides how long its titles are; a message has a limit. */
function shortened(text: string): string {
    const kept = new RegExp(`^.{0,${TITLE_MAX}}`, 'su').exec(text)![0];
    return kept.length < text.length ? `${kept}...` : kept;
}

export function formatItem(feedTitle: string, item: FeedItem): string {
    const title = escapeMarkdown(shortened(item.title));
    // Parentheses would end a CommonMark link early. A cut link would lead elsewhere, so a huge one is left out.
    const link = item.link && item.link.length <= LINK_MAX ? item.link : null;
    const address = link?.replaceAll('(', '%28').replaceAll(')', '%29');
    const heading = feedTitle ? `**${escapeMarkdown(shortened(feedTitle))}**\n` : '';
    return `${heading}${address ? `[${title}](${address})` : title}`;
}

async function postFeed(bot: Bot, config: RssConfig, url: string, feed: Feed): Promise<void> {
    const seen = bot.data.get<Record<string, string[]>>(SEEN_KEY) ?? {};
    const known = seen[url];
    const listed = new Set(feed.items.map((i) => i.id));
    // Every id the feed lists now stays, however many: a forgotten one would be posted again.
    const remember = (ids: string[]) => {
        const all = [...new Set([...(seen[url] ?? []), ...ids])];
        const gone = all.filter((id) => !listed.has(id)).slice(-GONE_KEPT);
        seen[url] = [...gone, ...all.filter((id) => listed.has(id))];
        return bot.data.set(SEEN_KEY, seen);
    };
    // A feed added now: what it already holds is not news.
    if (!known) return remember(feed.items.map((i) => i.id));

    // Feeds list the newest first; the channel reads oldest first.
    const posted = new Set(known);
    const fresh = feed.items.filter((i) => !posted.has(i.id)).reverse();
    const skipped = fresh.splice(0, Math.max(fresh.length - config.maxPerCheck, 0));
    if (skipped.length) await remember(skipped.map((i) => i.id));
    for (const item of fresh) {
        const id = itemMessageId(config.channelId, url, item.id);
        try {
            await bot.send(config.channelId, { id, text: formatItem(feed.title, item) });
        } catch (error) {
            // Content that is refused would be refused every time: left out, so it holds back nothing else.
            if (!(error instanceof HushgardBotError && error.code === 'invalid_content')) throw error;
            config.report(`warning: ${url}: an item was left out: ${error.message}`);
        }
        await remember([item.id]);
    }
}

/** Read every feed once. One that fails is reported and read again next time. */
export async function checkFeeds(bot: Bot, config: RssConfig): Promise<void> {
    for (const url of config.feeds) {
        try {
            await postFeed(bot, config, url, parseFeed(await config.fetchFeed(url)));
        } catch (error) {
            // Nothing more can be posted until an admin endorses the bot again.
            if (error instanceof HushgardBotError && error.code === 'bot_not_active') throw error;
            config.report(`warning: ${url}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}

export function setUpRssBot(bot: Bot, config: RssConfig): void {
    bot.command('feeds', { description: 'The feeds this bot posts' }, async ({ chatId, reply }) => {
        if (chatId !== config.channelId) return;
        await reply({ text: config.feeds.map((url) => `- ${escapeMarkdown(url)}`).join('\n') });
    });
}

/** Check the feeds now and then on the interval, until `signal` aborts. */
export async function watchFeeds(bot: Bot, config: RssConfig, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
        await checkFeeds(bot, config);
        await delay(config.intervalMs, undefined, { signal }).catch(() => undefined);
    }
}
