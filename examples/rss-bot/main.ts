import { Bot, FileStore } from '@nickbur/hushgard-bot-sdk';
import { rssConfig, setUpRssBot, watchFeeds } from './rss.ts';

const report = (line: string): void => {
    process.stdout.write(`${line}\n`);
};

const config = rssConfig(process.env, report);
const bot = await Bot.connect({
    store: FileStore.fromEnv(),
    onError: (error) => report(`warning: ${error instanceof Error ? error.message : String(error)}`),
    onRejected: ({ reason }) => report(`warning: refused a message (${reason})`),
});
setUpRssBot(bot, config);

const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
        stop.abort();
        bot.stop();
    });
}

report(`ok: ${bot.name} is running, key ${bot.fingerprint}`);
try {
    // The event loop keeps the channel's keys current; when it ends for good, so does the feed reader.
    await Promise.all([bot.start().finally(() => stop.abort()), watchFeeds(bot, config, stop.signal)]);
} catch (error) {
    report(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    stop.abort();
    bot.stop();
}
