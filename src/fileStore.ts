import { argon2, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { HushgardBotError } from './errors.js';
import type { BotState, BotStore } from './store.js';

/**
 * The default store: one file, encrypted with AES-256-GCM under a key derived from a passphrase with Argon2id
 * (RFC 9106, second recommended parameters). It holds the bot's private keys, so the passphrase belongs in the
 * environment of the bot's server, not next to the file.
 */

interface KdfParams {
    memory: number;
    passes: number;
    parallelism: number;
    salt: string;
}

interface Envelope extends KdfParams {
    v: 1;
    kdf: 'argon2id';
    nonce: string;
    tag: string;
    data: string;
}

const DEFAULT_KDF = { memory: 64 * 1024, passes: 3, parallelism: 4 };
/** Bounds on what a file may ask for, so a damaged one can't exhaust the machine. */
const MAX_KDF = { memory: 1024 * 1024, passes: 16, parallelism: 16 };
const AAD = Buffer.from('hushgard-bot-store-v1');
export const MIN_PASSPHRASE = 12;
export const DEFAULT_STORE_PATH = 'hushgard-bot.store';

const derive = promisify(argon2);
const locked = (reason: string, cause?: unknown) => new HushgardBotError('store_locked', reason, { cause });

export class FileStore implements BotStore {
    readonly path: string;
    private readonly passphrase: string;
    private derived: { params: KdfParams; key: Buffer } | null = null;

    constructor(path: string, passphrase: string) {
        if (passphrase.length < MIN_PASSPHRASE) {
            throw locked(`The store passphrase must have at least ${MIN_PASSPHRASE} characters`);
        }
        this.path = path;
        this.passphrase = passphrase;
    }

    /** `HUSHGARD_BOT_PASSPHRASE` (required) and `HUSHGARD_BOT_STORE` (the file). */
    static fromEnv(env: NodeJS.ProcessEnv = process.env): FileStore {
        const passphrase = env.HUSHGARD_BOT_PASSPHRASE;
        if (!passphrase) throw locked('Set HUSHGARD_BOT_PASSPHRASE to open the bot store');
        return new FileStore(env.HUSHGARD_BOT_STORE || DEFAULT_STORE_PATH, passphrase);
    }

    async load(): Promise<BotState | null> {
        let text: string;
        try {
            text = await readFile(this.path, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw error;
        }
        const { envelope, key } = await this.unlock(text);
        try {
            const cipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.nonce, 'base64'));
            cipher.setAAD(AAD);
            cipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
            const plain = Buffer.concat([cipher.update(Buffer.from(envelope.data, 'base64')), cipher.final()]);
            return JSON.parse(plain.toString('utf8')) as BotState;
        } catch (error) {
            this.derived = null;
            throw locked('The bot store does not open: wrong passphrase, or the file is damaged', error);
        }
    }

    async save(state: BotState): Promise<void> {
        // Serialized before the first wait: the caller goes on changing its object.
        const plain = Buffer.from(JSON.stringify(state), 'utf8');
        const { params, key } = await this.writingKey();
        const nonce = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', key, nonce);
        cipher.setAAD(AAD);
        const data = Buffer.concat([cipher.update(plain), cipher.final()]);
        const envelope: Envelope = {
            v: 1,
            kdf: 'argon2id',
            ...params,
            nonce: nonce.toString('base64'),
            tag: cipher.getAuthTag().toString('base64'),
            data: data.toString('base64'),
        };
        await this.replace(JSON.stringify(envelope));
    }

    /** A temporary file renamed over the old one, so a crash leaves one whole store or the other. */
    private async replace(text: string): Promise<void> {
        await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
        const temp = `${this.path}.${randomBytes(6).toString('hex')}.tmp`;
        try {
            const file = await open(temp, 'wx', 0o600);
            try {
                await file.writeFile(text);
                await file.sync();
            } finally {
                await file.close();
            }
            await rename(temp, this.path);
        } finally {
            await rm(temp, { force: true });
        }
    }

    private async keyFor(params: KdfParams): Promise<Buffer> {
        const key = await derive('argon2id', {
            message: this.passphrase,
            nonce: Buffer.from(params.salt, 'base64'),
            memory: params.memory,
            passes: params.passes,
            parallelism: params.parallelism,
            tagLength: 32,
        });
        this.derived = { params, key };
        return key;
    }

    private async writingKey(): Promise<{ params: KdfParams; key: Buffer }> {
        if (!this.derived) await this.keyFor({ ...DEFAULT_KDF, salt: randomBytes(16).toString('base64') });
        return this.derived!;
    }

    private async unlock(text: string): Promise<{ envelope: Envelope; key: Buffer }> {
        let envelope: Envelope;
        try {
            envelope = JSON.parse(text) as Envelope;
        } catch (error) {
            throw locked('The bot store is not a Hushgard bot store', error);
        }
        const { v, kdf, memory, passes, parallelism, salt } = envelope;
        const sane = (value: number, max: number) => Number.isInteger(value) && value > 0 && value <= max;
        const usable =
            v === 1 &&
            kdf === 'argon2id' &&
            sane(memory, MAX_KDF.memory) &&
            sane(passes, MAX_KDF.passes) &&
            sane(parallelism, MAX_KDF.parallelism) &&
            typeof salt === 'string';
        if (!usable) throw locked('The bot store has a format this version does not read');
        const params = { memory, passes, parallelism, salt };
        const cached = this.derived;
        const same = cached && JSON.stringify(cached.params) === JSON.stringify(params);
        return { envelope, key: same ? cached.key : await this.keyFor(params) };
    }
}
