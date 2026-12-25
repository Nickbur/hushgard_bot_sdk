import { Bot, FileStore } from '@nickbur/hushgard-bot-sdk';
import { deployConfig, setUpDeployBot, trustedKeys } from './deploy.ts';

const report = (line: string): void => {
    process.stdout.write(`${line}\n`);
};

const config = deployConfig(process.env, report);
const bot = await Bot.connect({
    store: FileStore.fromEnv(),
    trustedKeys: trustedKeys(config.deployers),
    onError: (error) => report(`warning: ${error instanceof Error ? error.message : String(error)}`),
    onRejected: ({ reason }) => report(`warning: refused a message (${reason})`),
    onKeyChange: ({ userId }) => report(`warning: ${userId} signs with a key that is not trusted`),
});
const deploys = setUpDeployBot(bot, config);
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => bot.stop());

report(`ok: ${bot.name} is running, key ${bot.fingerprint}`);
try {
    await bot.start();
} catch (error) {
    report(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
}
// A running deploy finishes and reports before the process ends.
await deploys.idle();
