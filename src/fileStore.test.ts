import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateIdentity, initCrypto } from '@nickbur/hushgard-crypto';
import { DEFAULT_STORE_PATH, FileStore } from './fileStore.js';
import { newState, type BotState } from './store.js';

const PASSPHRASE = 'correct horse battery staple';
let dir: string;
let path: string;
let state: BotState;

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hushgard-store-'));
    path = join(dir, 'nested', 'bot.store');
    await initCrypto();
    state = newState({ nodeUrl: 'https://n.test', botId: 'b', orgId: 'o', identity: generateIdentity('b') });
    state.botToken = 'hgbot_secret';
});

afterEach(() => rm(dir, { recursive: true, force: true }));

describe('FileStore', () => {
    it('has nothing before the first save', async () => {
        await expect(new FileStore(path, PASSPHRASE).load()).resolves.toBeNull();
    });

    it('keeps the state encrypted, readable only by its owner', async () => {
        const store = new FileStore(path, PASSPHRASE);

        await store.save(state);

        const text = await readFile(path, 'utf8');
        expect(text).not.toContain('hgbot_secret');
        expect(text).not.toContain(state.identity.xwingSeed);
        if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);
        await expect(new FileStore(path, PASSPHRASE).load()).resolves.toEqual(state);
        await expect(readdir(join(dir, 'nested'))).resolves.toEqual(['bot.store']);
    });

    it('writes each save under a new nonce and reads it back with the cached key', async () => {
        const store = new FileStore(path, PASSPHRASE);
        await store.save(state);
        const first = JSON.parse(await readFile(path, 'utf8')) as { nonce: string; salt: string };

        await store.save({ ...state, cursor: 9 });

        const second = JSON.parse(await readFile(path, 'utf8')) as { nonce: string; salt: string };
        expect(second.nonce).not.toBe(first.nonce);
        expect(second.salt).toBe(first.salt);
        await expect(store.load()).resolves.toMatchObject({ cursor: 9 });
    });

    it('does not open with another passphrase or after a change to the file', async () => {
        await new FileStore(path, PASSPHRASE).save(state);

        await expect(new FileStore(path, 'another passphrase').load()).rejects.toMatchObject({ code: 'store_locked' });

        const envelope = JSON.parse(await readFile(path, 'utf8')) as { data: string };
        envelope.data = Buffer.from('tampered').toString('base64');
        await writeFile(path, JSON.stringify(envelope));
        await expect(new FileStore(path, PASSPHRASE).load()).rejects.toMatchObject({ code: 'store_locked' });
    });

    it.each([
        ['not JSON', 'nope'],
        ['of another version', JSON.stringify({ v: 2 })],
        ['asking for too much memory', JSON.stringify({ v: 1, kdf: 'argon2id', memory: 1e12, passes: 1 })],
    ])('refuses a file %s', async (_name, text) => {
        const store = new FileStore(path, PASSPHRASE);
        await store.save(state);
        await writeFile(path, text);

        await expect(store.load()).rejects.toMatchObject({ code: 'store_locked' });
    });

    it('passes on other read errors', async () => {
        await expect(new FileStore(dir, PASSPHRASE).load()).rejects.toMatchObject({ code: 'EISDIR' });
    });

    it('wants a long enough passphrase from the environment', () => {
        expect(() => FileStore.fromEnv({})).toThrow('HUSHGARD_BOT_PASSPHRASE');
        expect(() => new FileStore(path, 'short')).toThrow('at least 12');
        expect(FileStore.fromEnv({ HUSHGARD_BOT_PASSPHRASE: PASSPHRASE }).path).toBe(DEFAULT_STORE_PATH);
        expect(FileStore.fromEnv({ HUSHGARD_BOT_PASSPHRASE: PASSPHRASE, HUSHGARD_BOT_STORE: path }).path).toBe(path);
    });
});
