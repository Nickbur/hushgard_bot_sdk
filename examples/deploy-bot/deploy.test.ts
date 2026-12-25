import { createHmac } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Bot } from '@nickbur/hushgard-bot-sdk';
import { FakeNode, type Person } from '../../src/testing/fakeNode.js';
import { deployConfig, parseDeployers, setUpDeployBot, trustedKeys, type DeployConfig } from './deploy.ts';
import { scriptEnv, scriptRunner, webhookRunner, type DeployRequest } from './runners.ts';

let node: FakeNode;
let owner: Person;
let member: Person;
let bot: Bot;
let done: Promise<void>;
let chatId: string;
let deploys: ReturnType<typeof setUpDeployBot>;
let config: DeployConfig;
const runs: DeployRequest[] = [];
const reports: string[] = [];
let result: () => Promise<string>;

beforeEach(async () => {
    node = await FakeNode.create();
    owner = node.person('Olena');
    member = node.person('Mark');
    const { store } = await node.register();
    chatId = await node.chat(owner, [member]);
    runs.length = 0;
    reports.length = 0;
    result = () => Promise.resolve('all good');
    config = {
        environments: ['staging', 'prod'],
        deployers: [{ userId: owner.userId, keyId: owner.publicKeyId }],
        run: (request) => {
            runs.push(request);
            return result();
        },
        openMs: 60_000,
        report: (line) => reports.push(line),
    };
    bot = await Bot.connect({
        store,
        fetch: node.fetch,
        keyWaitMs: 0,
        trustedKeys: trustedKeys(config.deployers),
    });
    deploys = setUpDeployBot(bot, config);
    done = bot.start();
});

afterEach(async () => {
    bot.stop();
    await done;
});

const texts = () => node.botMessages(chatId).map((m) => node.read(chatId, m).text as string);
const reply = (index: number) => vi.waitFor(() => expect(texts().length).toBeGreaterThan(index));

/** Ask for a deploy and give the id of the bot's question. */
async function ask(environment = 'staging'): Promise<string> {
    const before = texts().length;
    node.command(chatId, owner, 'deploy', environment);
    await reply(before);
    return node.botMessages(chatId).at(-1)!.id;
}

describe('/deploy', () => {
    it('asks with buttons and runs only after a confirmation', async () => {
        const question = await ask();
        expect(node.read(chatId, node.botMessages(chatId)[0]!)).toMatchObject({
            text: 'Deploy **staging**? Asked by Olena.',
            actions: [
                { id: 'deploy:confirm', value: 'staging' },
                { id: 'deploy:cancel', value: 'staging' },
            ],
        });
        expect(runs).toEqual([]);

        node.click(chatId, owner, question, 'deploy:confirm', 'staging');
        await reply(1);
        await deploys.idle();

        expect(runs).toMatchObject([{ environment: 'staging', requestedBy: owner.userId, confirmedBy: owner.userId }]);
        expect(texts()).toEqual([
            'Deploying **staging**, confirmed by Olena.',
            'Deployed **staging** in 0 s.\n```\nall good\n```',
        ]);
        expect(node.botMessages(chatId)[1]!.threadParentId).toBe(question);
    });

    it('reports a failed deploy with its output', async () => {
        result = () => Promise.reject(new Error('boom ``` end'));
        const question = await ask('prod');

        node.click(chatId, owner, question, 'deploy:confirm', 'prod');
        await reply(1);
        await deploys.idle();

        expect(texts()[1]).toBe("Deploy of **prod** failed after 0 s.\n```\nboom ''' end\n```");
    });

    it('runs one deploy of an environment at a time', async () => {
        let finish: (output: string) => void = () => undefined;
        result = () => new Promise((resolve) => (finish = resolve));
        const first = await ask();
        const second = await ask();

        node.click(chatId, owner, first, 'deploy:confirm', 'staging');
        node.click(chatId, owner, second, 'deploy:confirm', 'staging');
        await vi.waitFor(() => expect(texts()).toContain('A deploy of **staging** is already running.'));
        finish('');
        await deploys.idle();

        expect(runs).toHaveLength(1);
        expect(texts()).toContain('Deployed **staging** in 0 s.');
    });

    it('can be cancelled', async () => {
        const question = await ask();

        node.click(chatId, owner, question, 'deploy:cancel', 'staging');

        await vi.waitFor(() => expect(texts()).toEqual(['Deploy of **staging** cancelled by Olena.']));
        expect(runs).toEqual([]);
    });

    it('refuses people who are not listed', async () => {
        const question = await ask();

        node.command(chatId, member, 'deploy', 'staging');
        node.click(chatId, member, question, 'deploy:confirm', 'staging');
        node.click(chatId, member, question, 'deploy:cancel', 'staging');

        await vi.waitFor(() => expect(texts()).toHaveLength(4));
        expect(texts()[1]).toBe(`You can't deploy from here. Your user id: ${member.userId}`);
        expect(runs).toEqual([]);
    });

    it('explains the usage for an unknown environment', async () => {
        await ask('qa');

        expect(texts()).toEqual(['Usage: /deploy staging or prod']);
    });

    it('drops a request that waited too long', async () => {
        config.openMs = -1;
        const question = await ask();

        node.click(chatId, owner, question, 'deploy:confirm', 'staging');

        await vi.waitFor(() => expect(texts()).toEqual(['This deploy request has expired. Run /deploy again.']));
        expect(runs).toEqual([]);
    });

    it('keeps the deploy when its report cannot be sent', async () => {
        const question = await ask();
        let finish: (output: string) => void = () => undefined;
        result = () => new Promise((resolve) => (finish = resolve));
        node.click(chatId, owner, question, 'deploy:confirm', 'staging');
        await vi.waitFor(() => expect(runs).toHaveLength(1));
        node.botStatus = 'pending';

        finish('');
        await deploys.idle();

        expect(reports[0]).toContain('deploy report not sent');
        node.botStatus = 'active';
    });
});

describe('settings', () => {
    const key = 'ab'.repeat(32);

    it('reads the deployers with their fingerprints', () => {
        const spaced = key.match(/.{4}/g)!.join(' ').toUpperCase();

        const deployers = parseDeployers(`u1:${spaced}, u1:${'cd'.repeat(32)}`);

        expect(trustedKeys(deployers)).toEqual({ u1: [key, 'cd'.repeat(32)] });
        expect(() => parseDeployers('u1')).toThrow('userId:fingerprint');
    });

    it('wants environments and something to run', () => {
        const env = { DEPLOY_ENVS: 'staging,prod', DEPLOYERS: `u:${key}` };
        const none = () => undefined;

        expect(deployConfig({ ...env, DEPLOY_COMMAND: '/opt/deploy.sh' }, none)).toMatchObject({
            environments: ['staging', 'prod'],
        });
        expect(deployConfig({ ...env, DEPLOY_WEBHOOK_URL: 'https://ci.example.com' }, none).run).toBeTypeOf('function');
        expect(() => deployConfig(env, none)).toThrow('DEPLOY_COMMAND or DEPLOY_WEBHOOK_URL');
        expect(() => deployConfig({ DEPLOY_ENVS: 'a b' }, none)).toThrow('DEPLOY_ENVS');
        expect(() => deployConfig({}, none)).toThrow('DEPLOY_ENVS');
    });
});

describe('runners', () => {
    const request: DeployRequest = { id: 'r', environment: 'staging', requestedBy: 'a', confirmedBy: 'b' };
    let dir: string;

    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), 'hushgard-deploy-'));
    });

    afterEach(() => rm(dir, { recursive: true, force: true }));

    async function script(body: string): Promise<string> {
        const path = join(dir, 'deploy.sh');
        await writeFile(path, `#!/bin/sh\n${body}\n`);
        await chmod(path, 0o755);
        return path;
    }

    it("keeps the bot's secrets out of the script", () => {
        const env = scriptEnv({ PATH: '/bin', HUSHGARD_BOT_PASSPHRASE: 'secret' }, request);

        expect(env).toEqual({
            PATH: '/bin',
            DEPLOY_REQUEST_ID: 'r',
            DEPLOY_REQUESTED_BY: 'a',
            DEPLOY_CONFIRMED_BY: 'b',
        });
    });

    it.skipIf(process.platform === 'win32')('passes the environment as an argument, not to a shell', async () => {
        const path = await script('echo "to $1 by $DEPLOY_CONFIRMED_BY"');

        await expect(scriptRunner(path, 5_000)(request)).resolves.toBe('to staging by b\n');
        await expect(scriptRunner(path, 5_000)({ ...request, environment: '$(id)' })).resolves.toContain('$(id)');
    });

    it.skipIf(process.platform === 'win32')('fails with the output of a failed script', async () => {
        const failing = await script('echo broken >&2; exit 3');
        await expect(scriptRunner(failing, 5_000)(request)).rejects.toThrow('broken');

        const silent = await script('exit 3');
        await expect(scriptRunner(silent, 5_000)(request)).rejects.toThrow('Command failed');
    });

    it('signs the webhook body with the secret', async () => {
        const calls: RequestInit[] = [];
        const send = ((_url: string, init: RequestInit) => {
            calls.push(init);
            return Promise.resolve(new Response(null, { status: calls.length === 3 ? 500 : 200 }));
        }) as unknown as typeof fetch;

        await webhookRunner('https://ci.example.com', { secret: 's', timeoutMs: 1000, send })(request);
        await webhookRunner('https://ci.example.com', { timeoutMs: 1000, send })(request);
        await expect(webhookRunner('https://ci.example.com', { timeoutMs: 1000, send })(request)).rejects.toThrow(
            '500',
        );

        const signature = createHmac('sha256', 's').update(JSON.stringify(request)).digest('hex');
        expect(calls[0]!.headers).toMatchObject({ 'x-signature-256': `sha256=${signature}` });
        expect(calls[1]!.headers).not.toHaveProperty('x-signature-256');
    });
});
