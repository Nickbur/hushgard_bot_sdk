import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli, type CliIo } from './cli.js';
import { FileStore } from './fileStore.js';
import { FakeNode, NODE_URL } from './testing/fakeNode.js';

const PASSPHRASE = 'a passphrase for tests';
let dir: string;
let node: FakeNode;
let io: CliIo;
let output: string;

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hushgard-cli-'));
    node = await FakeNode.create();
    output = '';
    io = {
        env: {
            HUSHGARD_NODE_URL: NODE_URL,
            HUSHGARD_BOT_PASSPHRASE: PASSPHRASE,
            HUSHGARD_BOT_STORE: join(dir, 'bot.store'),
        },
        out: (text) => {
            output += text;
        },
        input: new PassThrough(),
        fetch: node.fetch,
    };
});

function typed(text: string, isTTY = false): CliIo['input'] {
    const input = Object.assign(new PassThrough(), { isTTY });
    input.end(text);
    return input;
}

afterEach(() => rm(dir, { recursive: true, force: true }));

/** `register` with the token in the environment. */
const register = (...args: string[]) =>
    runCli(['register', ...args], {
        ...io,
        env: { ...io.env, HUSHGARD_REGISTRATION_TOKEN: node.registrationToken },
    });

const store = () => new FileStore(join(dir, 'bot.store'), PASSPHRASE);

describe('hushgard-bot', () => {
    it('registers and shows the fingerprint to compare', async () => {
        await expect(register()).resolves.toBe(0);

        const { identity } = (await store().load())!;
        const shown = identity.publicKeyId.match(/.{4}/g)!.join(' ');
        expect(output).toContain('Registered "Deploy"');
        expect(output).toContain(shown);
        output = '';
        await expect(runCli(['fingerprint'], io)).resolves.toBe(0);
        expect(output).toBe(`${shown}\n`);
    });

    it('can make a new key', async () => {
        await register();
        const first = (await store().load())!.identity.publicKeyId;

        await expect(register('--new-key')).resolves.toBe(0);

        expect((await store().load())!.identity.publicKeyId).not.toBe(first);
    });

    it.each([false, true])('reads the registration token from the input (terminal: %s)', async (isTTY) => {
        const input = typed(`${node.registrationToken}\n`, isTTY);

        await expect(runCli(['register'], { ...io, input })).resolves.toBe(0);

        expect((await store().load())!.botToken).toBe(node.botToken);
        expect(output).not.toContain(node.registrationToken);
        expect(output.includes('Paste the registration token')).toBe(isTTY);
    });

    it('takes no registration token as an argument', async () => {
        await expect(runCli(['register', node.registrationToken], io)).resolves.toBe(2);

        expect(output).not.toContain(node.registrationToken);
        expect(node.requests).toEqual([]);
    });

    it('explains what is missing', async () => {
        await expect(runCli(['register'], { ...io, input: typed('') })).resolves.toBe(2);
        expect(output).toContain('No token given');
        const { HUSHGARD_NODE_URL: _url, ...env } = io.env;
        await expect(runCli(['register'], { ...io, env })).resolves.toBe(2);
        expect(output).toContain('Set HUSHGARD_NODE_URL.');
        await expect(runCli([], io)).resolves.toBe(2);
        await expect(runCli(['unknown'], io)).resolves.toBe(2);
    });

    it('trusts a key pasted with its spaces', async () => {
        await register();
        const key = 'ab'.repeat(32);

        await expect(runCli(['trust', 'user-1', ...key.match(/.{4}/g)!], io)).resolves.toBe(0);

        expect((await store().load())!.pins['user-1']).toEqual([key]);
        await expect(runCli(['trust', 'user-1', 'abcd'], io)).resolves.toBe(2);
    });

    it.each([false, true])('takes a new token from the input (terminal: %s), never showing it', async (isTTY) => {
        await register();
        node.botToken = 'hgbot_rotated';
        output = '';

        await expect(runCli(['set-token'], { ...io, input: typed('  hgbot_rotated\r\n', isTTY) })).resolves.toBe(0);

        expect((await store().load())!.botToken).toBe('hgbot_rotated');
        expect(output).toContain('ok: "Deploy" has its new token');
        expect(output).not.toContain('hgbot_rotated');
        expect(output.includes('Paste the new bot token')).toBe(isTTY);
    });

    it('takes a new token from the environment', async () => {
        await register();
        node.botToken = 'hgbot_rotated';
        io.env.HUSHGARD_BOT_TOKEN = 'hgbot_rotated';

        await expect(runCli(['set-token'], io)).resolves.toBe(0);

        expect((await store().load())!.botToken).toBe('hgbot_rotated');
    });

    it('refuses a token as an argument, an empty one and a wrong one', async () => {
        await register();
        output = '';

        await expect(runCli(['set-token', 'hgbot_in_history'], io)).resolves.toBe(2);
        expect(output).not.toContain('hgbot_in_history');
        await expect(runCli(['set-token'], { ...io, input: typed('') })).resolves.toBe(2);
        await expect(runCli(['set-token'], { ...io, input: typed('hgbot_wrong\n') })).resolves.toBe(1);

        expect(output).toContain('No token given');
        expect(output).toContain('FAIL: The node does not take this token');
        expect((await store().load())!.botToken).toBe('hgbot_test');
    });

    it('says FAIL with the reason', async () => {
        await expect(runCli(['fingerprint'], io)).resolves.toBe(1);
        expect(output).toContain('FAIL: No bot in');

        await expect(runCli(['register'], { ...io, input: typed('wrong-token\n') })).resolves.toBe(1);
        expect(output).toContain('FAIL: invalid_registration_token');
    });
});
