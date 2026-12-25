#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { HushgardBotError } from './errors.js';
import { FileStore } from './fileStore.js';
import { fingerprint, registerBot } from './register.js';
import { setBotToken } from './token.js';

const USAGE = `Usage:
  hushgard-bot register [--new-key]           register with the one-time token from the admin panel;
                                              reads it from HUSHGARD_REGISTRATION_TOKEN or standard input
  hushgard-bot set-token                      use a new bot token from the admin panel (stop the bot first);
                                              reads it from HUSHGARD_BOT_TOKEN or standard input
  hushgard-bot fingerprint                    show the bot's key fingerprint
  hushgard-bot trust <userId> <key id>        trust a person's new key (stop the bot first)

Environment:
  HUSHGARD_NODE_URL             the organization's server, for register
  HUSHGARD_BOT_PASSPHRASE       encrypts the bot store (at least 12 characters)
  HUSHGARD_BOT_STORE            the store file, default ./hushgard-bot.store
  HUSHGARD_REGISTRATION_TOKEN   the one-time token, for register
  HUSHGARD_BOT_TOKEN            the new token, for set-token

Tokens are never taken as arguments: those stay in the shell history and show in the process list.
`;

export interface CliIo {
    env: NodeJS.ProcessEnv;
    out: (text: string) => void;
    /** Where a secret is read from. */
    input: NodeJS.ReadableStream & { isTTY?: boolean };
    fetch?: typeof fetch;
}

/** The first line of the input. What is typed at a terminal is not shown. */
async function readLine(input: CliIo['input']): Promise<string> {
    const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
    const lines = createInterface({ input, output: silent, terminal: Boolean(input.isTTY) });
    for await (const line of lines) {
        lines.close();
        return line.trim();
    }
    return '';
}

/** A token from the environment variable, else from the input. */
async function readToken(io: CliIo, variable: string, prompt: string): Promise<string> {
    const set = io.env[variable];
    if (set) return set;
    if (io.input.isTTY) io.out(prompt);
    const typed = await readLine(io.input);
    if (io.input.isTTY) io.out('\n');
    return typed;
}

/** Says how tokens are given. Never repeats what it was handed. */
function refuseArguments(io: CliIo): number {
    io.out(`A token is not taken as an argument: pipe it in or use the environment.\n\n${USAGE}`);
    return 2;
}

function noToken(io: CliIo): number {
    io.out(`No token given.\n\n${USAGE}`);
    return 2;
}

async function register(args: string[], io: CliIo): Promise<number> {
    if (args.some((a) => a !== '--new-key')) return refuseArguments(io);
    const nodeUrl = io.env.HUSHGARD_NODE_URL;
    if (!nodeUrl) {
        io.out(`Set HUSHGARD_NODE_URL.\n\n${USAGE}`);
        return 2;
    }
    const store = FileStore.fromEnv(io.env);
    const prompt = 'Paste the registration token and press Enter: ';
    const token = await readToken(io, 'HUSHGARD_REGISTRATION_TOKEN', prompt);
    if (!token) return noToken(io);
    const registered = await registerBot({
        nodeUrl,
        registrationToken: token,
        store,
        newKey: args.includes('--new-key'),
        fetch: io.fetch,
    });
    io.out(
        `Registered "${registered.name}" (${registered.botId}).\n\n` +
            `Key fingerprint:\n${registered.fingerprint}\n\n` +
            'An organization admin endorses the bot in the Hushgard app: compare this fingerprint there first.\n',
    );
    return 0;
}

async function setToken(args: string[], io: CliIo): Promise<number> {
    if (args.length) return refuseArguments(io);
    const store = FileStore.fromEnv(io.env);
    const botToken = await readToken(io, 'HUSHGARD_BOT_TOKEN', 'Paste the new bot token and press Enter: ');
    if (!botToken) return noToken(io);
    const { name } = await setBotToken({ store, botToken, fetch: io.fetch });
    io.out(`ok: "${name}" has its new token. Start the bot again.\n`);
    return 0;
}

async function loaded(io: CliIo) {
    const store = FileStore.fromEnv(io.env);
    const state = await store.load();
    if (!state) throw new HushgardBotError('not_registered', `No bot in ${store.path}: register first`);
    return { store, state };
}

async function trust(args: string[], io: CliIo): Promise<number> {
    const [userId, ...rest] = args;
    // The fingerprint may be pasted with its spaces.
    const publicKeyId = rest.join('').replaceAll(' ', '').toLowerCase();
    if (!userId || !/^[0-9a-f]{64}$/.test(publicKeyId)) {
        io.out(USAGE);
        return 2;
    }
    const { store, state } = await loaded(io);
    state.pins[userId] = [...new Set([...(state.pins[userId] ?? []), publicKeyId])];
    await store.save(state);
    io.out(`Trusted ${fingerprint(publicKeyId)} for ${userId}.\n`);
    return 0;
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
    const [command, ...args] = argv;
    try {
        if (command === 'register') return await register(args, io);
        if (command === 'set-token') return await setToken(args, io);
        if (command === 'trust') return await trust(args, io);
        if (command === 'fingerprint') {
            const { state } = await loaded(io);
            io.out(`${fingerprint(state.identity.publicKeyId)}\n`);
            return 0;
        }
    } catch (error) {
        io.out(`FAIL: ${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
    }
    io.out(USAGE);
    return 2;
}

if (import.meta.main) {
    process.exitCode = await runCli(process.argv.slice(2), {
        env: process.env,
        out: (text) => process.stdout.write(text),
        input: process.stdin,
    });
}
