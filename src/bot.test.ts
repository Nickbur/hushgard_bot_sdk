import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateIdentity, publicIdentity } from '@nickbur/hushgard-crypto';
import { Bot, type ActionContext, type BotOptions, type CommandContext, type Rejected } from './bot.js';
import { HushgardApiError, HushgardBotError } from './errors.js';
import { MemoryStore, type BotStore } from './store.js';
import { FakeNode, failure, json, type Person } from './testing/fakeNode.js';
import type { KeyChange } from './trust.js';
import type { IncomingMessage } from './types.js';

let node: FakeNode;
let owner: Person;
let member: Person;
let store: BotStore;
let chatId: string;
const running: { bot: Bot; done: Promise<void> }[] = [];

const rejected: Rejected[] = [];
const errors: unknown[] = [];
const keyChanges: KeyChange[] = [];

const quickSleep = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

async function connect(options: Partial<BotOptions> = {}): Promise<Bot> {
    return Bot.connect({
        store,
        fetch: node.fetch,
        sleep: quickSleep,
        keyWaitMs: 500,
        onRejected: (r) => rejected.push(r),
        onError: (e) => errors.push(e),
        onKeyChange: (c) => keyChanges.push(c),
        ...options,
    });
}

function start(bot: Bot): void {
    running.push({ bot, done: bot.start() });
}

async function stopAll(): Promise<void> {
    for (const { bot, done } of running.splice(0)) {
        bot.stop();
        await done;
    }
}

/** Every event the node has sent is handled and the cursor saved. */
async function handled(): Promise<void> {
    await vi.waitFor(async () => expect((await store.load())!.cursor).toBe(node.events.at(-1)!.cursor));
}

beforeEach(async () => {
    node = await FakeNode.create();
    owner = node.person('Olena');
    member = node.person('Mark');
    store = new MemoryStore();
    await node.register(store);
    chatId = await node.chat(owner, [member]);
    rejected.length = 0;
    errors.length = 0;
    keyChanges.length = 0;
});

afterEach(stopAll);

describe('connect', () => {
    it('loads the registered bot and shows its status and fingerprint', async () => {
        node.botStatus = 'pending';
        const bot = await connect();

        expect(bot.id).toBe(node.botId);
        expect(bot.name).toBe('Deploy');
        expect(bot.fingerprint.replaceAll(' ', '')).toBe(node.botKey!.publicKeyId);
        expect(await bot.status()).toBe('pending');
    });

    it('refuses a store without a registered bot', async () => {
        await expect(connect({ store: new MemoryStore() })).rejects.toMatchObject({ code: 'not_registered' });
    });
});

describe('messages', () => {
    it('delivers a verified message with its author and role', async () => {
        const bot = await connect();
        const got: IncomingMessage[] = [];
        bot.onMessage((m) => {
            got.push(m);
        });
        start(bot);

        node.say(chatId, member, { text: 'hello', mentions: [node.botId] });
        await handled();

        expect(got).toHaveLength(1);
        expect(got[0]).toMatchObject({
            text: 'hello',
            mentions: [node.botId],
            author: { userId: member.userId, role: 'member', isBot: false },
            keyVersion: 1,
        });
        expect(rejected).toEqual([]);
    });

    it('delivers each message once, also when the event comes again', async () => {
        const bot = await connect();
        const got: string[] = [];
        bot.onMessage((m) => {
            got.push(m.text);
        });
        start(bot);

        const wire = node.say(chatId, member, { text: 'once' });
        node.emit('message.new', chatId, { ...wire });
        await handled();

        expect(got).toEqual(['once']);
    });

    it('does not repeat what was handled before a restart', async () => {
        const first = await connect();
        const got: string[] = [];
        first.onMessage((m) => {
            got.push(m.text);
        });
        start(first);
        node.say(chatId, member, { text: 'before' });
        await handled();
        await stopAll();

        const second = await connect();
        second.onMessage((m) => {
            got.push(m.text);
        });
        node.say(chatId, member, { text: 'while off' });
        start(second);
        await handled();

        expect(got).toEqual(['before', 'while off']);
    });

    it('tells about edits and deletions', async () => {
        const bot = await connect();
        const edits: string[] = [];
        const deleted: string[] = [];
        bot.onEdit((m) => {
            edits.push(m.text);
        });
        bot.onDelete((ref) => {
            deleted.push(ref.id);
        });
        start(bot);

        const wire = node.say(chatId, member, { text: 'first' });
        node.emit('message.edit', chatId, { ...wire, edited: true });
        node.emit('message.edit', chatId, { id: wire.id });
        node.emit('message.delete', chatId, { id: wire.id, threadParentId: null, wasPinned: false });
        await handled();

        expect(edits).toEqual(['first']);
        expect(deleted).toEqual([wire.id]);
    });

    it('refuses a message signed by someone else than its author', async () => {
        const bot = await connect();
        const got: string[] = [];
        bot.onMessage((m) => {
            got.push(m.text);
        });
        start(bot);

        const wire = node.say(chatId, member, { text: 'really me' }, { silent: true });
        node.emit('message.new', chatId, { ...wire, authorId: owner.userId });
        await handled();

        expect(got).toEqual([]);
        expect(rejected).toEqual([{ chatId, messageId: wire.id, reason: 'undecryptable' }]);
    });

    it('refuses a message of someone who is not a member by the signed log', async () => {
        const stranger = node.person('Stranger');
        const bot = await connect();
        start(bot);

        const wire = node.say(chatId, stranger, { text: 'let me in' });
        await handled();

        expect(rejected).toEqual([{ chatId, messageId: wire.id, reason: 'not_member' }]);
    });

    it('refuses what it cannot read at all', async () => {
        const bot = await connect();
        start(bot);

        const wire = node.say(chatId, member, { text: 'x' }, { silent: true });
        node.emit('message.new', chatId, { ...wire, encryptData: 'not an envelope' });
        await handled();

        expect(rejected).toMatchObject([{ reason: 'malformed' }]);
    });

    it('keeps a message until its key is sealed to the bot', async () => {
        const bot = await connect();
        const got: string[] = [];
        bot.onMessage((m) => {
            got.push(m.text);
        });
        start(bot);
        const chat = node.chats.get(chatId)!;
        node.rotate(chatId, owner);
        const sealed = chat.botKeys.pop()!;

        node.say(chatId, member, { text: 'early' });
        await handled();
        expect(got).toEqual([]);
        expect((await store.load())!.pending).toHaveLength(1);

        chat.botKeys.push(sealed);
        node.emit('member.keyed', chatId, { chatId, userId: node.botId });
        await handled();

        expect(got).toEqual(['early']);
        expect((await store.load())!.pending).toEqual([]);
    });

    it('refuses a key whose maker was not a member', async () => {
        const stranger = node.person('Stranger');
        const bot = await connect();
        start(bot);
        node.rotate(chatId, stranger);

        node.say(chatId, member, { text: 'x' });
        await handled();

        expect(rejected).toContainEqual({
            chatId,
            reason: 'key_rejected',
            detail: 'version 2: its maker was not a member when it was made',
        });
    });

    it('refuses a chat whose member log was rewritten', async () => {
        const bot = await connect();
        start(bot);
        node.say(chatId, member, { text: 'one' });
        await handled();
        node.chats.get(chatId)!.roster.pop();
        node.emit('members.updated', chatId, { chatId });

        node.say(chatId, node.person('Added'), { text: 'two' });
        await handled();

        expect(errors).toContainEqual(expect.objectContaining({ code: 'chat_unverified' }));
    });

    it('returns the verified history of a chat', async () => {
        const bot = await connect();
        node.say(chatId, member, { text: 'old' }, { silent: true });
        node.command(chatId, member, 'deploy');
        node.say(chatId, node.person('Stranger'), { text: 'forged' }, { silent: true });
        await bot.send(chatId, { text: 'mine' });

        const history = await bot.history(chatId);

        expect(history.map((m) => m.text)).toEqual(['old', 'mine']);
        expect(history[1]!.author.isBot).toBe(true);
        expect(rejected).toMatchObject([{ reason: 'not_member' }]);
    });
});

describe('keys of people', () => {
    it('refuses a changed key until the operator trusts it', async () => {
        const bot = await connect();
        const got: string[] = [];
        bot.onMessage((m) => {
            got.push(m.text);
        });
        start(bot);
        node.say(chatId, member, { text: 'first key' });
        await handled();

        const replaced = { ...generateIdentity(member.userId), name: member.name };
        node.identities.set(replaced.publicKeyId, publicIdentity(replaced));
        node.say(chatId, replaced, { text: 'second key' });
        node.say(chatId, replaced, { text: 'again' });
        await handled();

        expect(got).toEqual(['first key']);
        expect(keyChanges).toEqual([
            { userId: member.userId, publicKeyId: replaced.publicKeyId, trusted: [member.publicKeyId] },
        ]);
        expect(rejected.map((r) => r.reason)).toEqual(['untrusted_key', 'untrusted_key']);

        await bot.trust(member.userId, replaced.publicKeyId);
        node.say(chatId, replaced, { text: 'trusted now' });
        await handled();
        expect(got).toEqual(['first key', 'trusted now']);
    });

    it('never trusts another key than the one the operator configured, though it was pinned before', async () => {
        const first = await connect();
        await first.trust(owner.userId, owner.publicKeyId);
        const bot = await connect({
            trustedKeys: { [owner.userId]: ['0'.repeat(64)] },
            verifier: { accept: () => true },
        });
        start(bot);

        node.say(chatId, member, { text: 'x' });
        await handled();

        expect(errors).toContainEqual(expect.objectContaining({ code: 'chat_unverified' }));
        expect(keyChanges).toMatchObject([{ userId: owner.userId }]);
    });
});

describe('commands', () => {
    async function withCommand(options: Partial<BotOptions> = {}) {
        const bot = await connect(options);
        const calls: CommandContext[] = [];
        bot.command('deploy', { description: 'Deploy', usage: '/deploy <env>' }, async (ctx) => {
            calls.push(ctx);
            await ctx.reply({ text: `Deploying ${ctx.args}` });
        });
        start(bot);
        return { bot, calls };
    }

    /** A `/deploy` with the send time the test chooses, or none. */
    const deployAt = (sentAt?: string, author = owner) =>
        node.say(
            chatId,
            author,
            { botId: node.botId, command: 'deploy', args: '', ...(sentAt === undefined ? {} : { sentAt }) },
            { kind: 'bot_command' },
        );
    const minutesAway = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

    afterEach(() => {
        vi.useRealTimers();
    });

    it('publishes the command list', async () => {
        await withCommand();

        await vi.waitFor(() =>
            expect(node.commands).toEqual([{ command: 'deploy', description: 'Deploy', usage: '/deploy <env>' }]),
        );
    });

    it('runs a command of a verified member, with their signed role', async () => {
        const { calls } = await withCommand();

        node.command(chatId, owner, 'deploy', 'staging');
        await handled();

        expect(calls).toMatchObject([
            { command: 'deploy', args: 'staging', user: { userId: owner.userId, role: 'owner', name: 'Olena' } },
        ]);
        expect(node.read(chatId, node.botMessages(chatId)[0]!)).toMatchObject({ text: 'Deploying staging' });
    });

    it('answers in the thread the command was typed in', async () => {
        const { calls } = await withCommand();
        const parent = node.say(chatId, owner, { text: 'topic' }, { silent: true });

        node.command(chatId, owner, 'deploy', 'staging', parent.id);
        await handled();

        expect(calls[0]!.threadParentId).toBe(parent.id);
        expect(node.botMessages(chatId)[0]!.threadParentId).toBe(parent.id);
    });

    it('runs a command at most once', async () => {
        const { calls } = await withCommand();

        const wire = node.command(chatId, owner, 'deploy', 'staging');
        node.emit('message.new', chatId, { ...wire });
        node.emit('message.edit', chatId, { ...wire });
        await handled();

        expect(calls).toHaveLength(1);
    });

    it.each([
        ['sent more than 10 minutes ago', -11],
        ['sent more than 2 minutes ahead of the clock of the bot', 3],
    ])('does not run one %s', async (_name, minutes) => {
        const { calls } = await withCommand();

        deployAt(minutesAway(minutes));
        await handled();

        expect(calls).toEqual([]);
        expect(rejected).toMatchObject([{ reason: 'stale' }]);
    });

    it('runs one within the window, whatever time the node gives it', async () => {
        const { calls } = await withCommand();
        const payload = { botId: node.botId, command: 'deploy', args: '' };
        const createdAt = new Date(0).toISOString();

        node.say(chatId, owner, { ...payload, sentAt: minutesAway(-9) }, { kind: 'bot_command', createdAt });
        deployAt(minutesAway(1));
        await handled();

        expect(calls).toHaveLength(2);
    });

    it.each([undefined, 'now-ish'])('refuses a command whose signed time is %s', async (sentAt) => {
        const { calls } = await withCommand();

        deployAt(sentAt);
        await handled();

        expect(calls).toEqual([]);
        expect(rejected).toMatchObject([{ reason: 'malformed' }]);
    });

    it('does not run a command it dropped from memory, also with a wider window after a restart', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const { calls } = await withCommand();
        const first = node.command(chatId, owner, 'deploy', 'staging');
        await handled();
        vi.setSystemTime(Date.now() + 20 * 60_000);
        node.command(chatId, owner, 'deploy', 'prod');
        await handled();
        expect((await store.load())!.claimed).toHaveLength(1);
        await stopAll();

        const again = await withCommand({ maxCommandAgeMs: 24 * 60 * 60_000 });
        node.emit('message.new', chatId, { ...first });
        await handled();

        expect(calls).toHaveLength(2);
        expect(again.calls).toEqual([]);
        expect(rejected).toMatchObject([{ reason: 'stale' }]);
    });

    it('never runs a command again, however many messages came since and whatever time the node gives', async () => {
        const { calls } = await withCommand();
        const wire = node.command(chatId, owner, 'deploy', 'staging');
        await handled();
        await stopAll();
        // More messages than the bot remembers push every older message id out.
        const state = (await store.load())!;
        state.handled = Array.from({ length: 5_000 }, (_, i) => `later-${i}`);
        await store.save(state);

        const again = await withCommand();
        node.emit('message.new', chatId, { ...wire, createdAt: new Date().toISOString() });
        await handled();

        expect(calls).toHaveLength(1);
        expect(again.calls).toEqual([]);
    });

    it('keeps a command from the future refused once its time has come', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const { calls } = await withCommand();
        const wire = deployAt(minutesAway(3));
        await handled();

        vi.setSystemTime(Date.now() + 2 * 60_000);
        node.emit('message.new', chatId, { ...wire });
        await handled();

        expect(calls).toEqual([]);
    });

    it('keeps a command refused for its author refused once they are a member', async () => {
        const { calls } = await withCommand();
        const late = node.person('Late');
        const wire = deployAt(minutesAway(0), late);
        await handled();

        await node.change(chatId, owner, { op: 'add', userIds: [late.userId] });
        node.chats.get(chatId)!.members.push({ userId: late.userId, role: 'member', bot: false, name: 'Late' });
        node.emit('members.added', chatId, { chatId, added: [late.userId] });
        node.emit('message.new', chatId, { ...wire });
        await handled();

        expect(calls).toEqual([]);
        expect(rejected).toMatchObject([{ reason: 'not_member' }]);
    });

    it.each([
        ['an unknown command', { command: 'destroy', args: '' }, 'unknown_command'],
        ['a broken payload', { command: 'UPPER' }, 'malformed'],
    ])('refuses %s', async (_name, payload, reason) => {
        const { calls } = await withCommand();

        const sentAt = new Date().toISOString();
        node.say(chatId, owner, { botId: node.botId, sentAt, ...payload }, { kind: 'bot_command' });
        await handled();

        expect(calls).toEqual([]);
        expect(rejected).toMatchObject([{ reason }]);
    });

    it('leaves a command for another bot alone', async () => {
        const { calls } = await withCommand();

        const payload = { botId: 'other', command: 'deploy', args: '', sentAt: new Date().toISOString() };
        node.say(chatId, owner, payload, { kind: 'bot_command' });
        await handled();

        expect(calls).toEqual([]);
        expect(rejected).toEqual([]);
    });

    it('refuses someone the node no longer lists, though the log still does', async () => {
        const { calls } = await withCommand();
        const chat = node.chats.get(chatId)!;
        chat.members = chat.members.filter((m) => m.userId !== member.userId);

        node.command(chatId, member, 'deploy');
        await handled();

        expect(calls).toEqual([]);
        expect(rejected).toMatchObject([{ reason: 'not_member' }]);
    });

    it('takes no command from another program', async () => {
        const other = node.person('Other bot');
        const { calls } = await withCommand();
        const chat = node.chats.get(chatId)!;
        chat.members.push({ userId: other.userId, role: 'member', bot: true, name: other.name });

        node.command(chatId, other, 'deploy');
        await handled();

        expect(calls).toEqual([]);
        expect(rejected).toMatchObject([{ reason: 'not_member' }]);
    });

    it('reports a handler that throws and goes on', async () => {
        const bot = await connect();
        bot.command('boom', { description: 'Boom' }, () => {
            throw new Error('boom');
        });
        start(bot);

        node.command(chatId, owner, 'boom');
        await handled();

        expect(errors).toEqual([new Error('boom')]);
    });

    it('refuses a command it could not publish', async () => {
        const bot = await connect();
        const noop = () => undefined;

        expect(() => bot.command('Bad Name', { description: 'x' }, noop)).toThrow(HushgardBotError);
        for (let i = 0; i < 50; i += 1) bot.command(`c${i}`, { description: 'x' }, noop);
        expect(() => bot.command('c50', { description: 'x' }, noop)).toThrow('at most 50');
    });
});

describe('buttons and menus', () => {
    async function withButtons() {
        const bot = await connect();
        const clicks: ActionContext[] = [];
        bot.action('confirm', async (ctx) => {
            clicks.push(ctx);
            await ctx.update({ text: 'Confirmed' });
            await ctx.reply({ text: 'Started' });
        });
        bot.action('env', (ctx) => {
            clicks.push(ctx);
        });
        const sent = await bot.send(chatId, {
            text: 'Deploy?',
            actions: [
                { type: 'button', id: 'confirm', label: 'Yes', value: 'staging' },
                { type: 'menu', id: 'env', label: 'Where', options: [{ label: 'Prod', value: 'prod' }] },
            ],
        });
        start(bot);
        return { bot, clicks, sent };
    }

    it('delivers a click and lets the bot replace its message and answer under it', async () => {
        const { clicks, sent } = await withButtons();

        node.click(chatId, member, sent.id, 'confirm', 'staging');
        await handled();

        expect(clicks).toMatchObject([{ actionId: 'confirm', value: 'staging', messageId: sent.id }]);
        const [question, answer] = node.botMessages(chatId);
        expect(node.read(chatId, question!)).toMatchObject({ text: 'Confirmed' });
        expect(node.read(chatId, question!)).not.toHaveProperty('actions');
        expect(answer!.threadParentId).toBe(sent.id);
    });

    it('takes only a value the menu offered', async () => {
        const { clicks, sent } = await withButtons();

        node.click(chatId, member, sent.id, 'env', 'somewhere else');
        node.click(chatId, member, sent.id, 'env', 'prod');
        await handled();

        expect(clicks.map((c) => c.value)).toEqual(['prod']);
        expect(rejected).toMatchObject([{ reason: 'unknown_action' }]);
    });

    it('refuses a click on a button that is gone', async () => {
        const { clicks, sent } = await withButtons();
        node.click(chatId, member, sent.id, 'confirm', 'staging');
        await handled();

        node.click(chatId, member, sent.id, 'confirm', 'staging');
        await handled();

        expect(clicks).toHaveLength(1);
        expect(rejected).toMatchObject([{ reason: 'unknown_action' }]);
    });

    it('refuses a click without a payload and ignores one for another bot', async () => {
        await withButtons();

        node.say(chatId, member, { botId: node.botId }, { kind: 'bot_action' });
        const other = { botId: 'other', messageId: 'm', actionId: 'a', sentAt: new Date().toISOString() };
        node.say(chatId, member, other, { kind: 'bot_action' });
        await handled();

        expect(rejected).toMatchObject([{ reason: 'malformed' }]);
    });

    it('refuses a click from someone outside the chat', async () => {
        const stranger = node.person('Stranger');
        const { clicks, sent } = await withButtons();

        node.click(chatId, stranger, sent.id, 'confirm', 'staging');
        await handled();

        expect(clicks).toEqual([]);
        expect(rejected).toMatchObject([{ reason: 'not_member' }]);
    });
});

describe('sending', () => {
    it('encrypts under the newest key and signs as the bot', async () => {
        const bot = await connect();
        node.rotate(chatId, owner);

        const sent = await bot.send(chatId, { text: 'report', mentions: [owner.userId] });

        const [message] = node.botMessages(chatId);
        expect(message).toMatchObject({ id: sent.id, kind: 'text' });
        expect(node.read(chatId, message!)).toMatchObject({ text: 'report', mentions: [owner.userId] });
        expect(JSON.parse(message!.encryptData!)).toMatchObject({ e: 2, k: node.botKey!.publicKeyId });
    });

    it('replies in the thread of a message', async () => {
        const bot = await connect();
        const parent = node.say(chatId, member, { text: 'question' }, { silent: true });

        await bot.reply({ chatId, id: parent.id, threadParentId: null }, { text: 'answer' });
        await bot.reply({ chatId, id: 'reply-id', threadParentId: parent.id }, { text: 'more' });

        expect(node.botMessages(chatId).map((m) => m.threadParentId)).toEqual([parent.id, parent.id]);
    });

    it('waits for the members to make the next key, and asks for it', async () => {
        const bot = await connect({ keyWaitMs: 5_000 });
        await node.remove(chatId, member.userId, owner);
        let asked = false;
        node.scripted.push((r) => {
            // The first post is the empty message that makes the node ask the members.
            if (!asked && r.path.endsWith('/messages') && r.method === 'POST') node.rotate(chatId, owner);
            asked ||= r.method === 'POST';
            return null;
        });

        await bot.send(chatId, { text: 'after the removal' });

        const posts = node.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/messages'));
        expect(posts).toHaveLength(2);
        const [message] = node.botMessages(chatId);
        expect(node.read(chatId, message!)).toMatchObject({ text: 'after the removal' });
    });

    it('gives up when no member makes the key, writing nothing under the old one', async () => {
        const bot = await connect({ keyWaitMs: 30 });
        await node.remove(chatId, member.userId, owner);

        await expect(bot.send(chatId, { text: 'secret' })).rejects.toMatchObject({ code: 'key_rotation_due' });

        expect(node.botMessages(chatId)).toEqual([]);
    });

    it('holds back when the log shows a departure the node keeps quiet about', async () => {
        const bot = await connect({ keyWaitMs: 0 });
        await node.remove(chatId, member.userId, owner);
        node.chats.get(chatId)!.rotationDue = false;

        await expect(bot.send(chatId, { text: 'secret' })).rejects.toMatchObject({ code: 'key_rotation_due' });
    });

    it('never goes back to an older key than it has seen', async () => {
        const bot = await connect({ keyWaitMs: 0 });
        node.rotate(chatId, owner);
        await bot.send(chatId, { text: 'under two' });
        // A node that was rolled back serves version 1 as the newest again.
        node.chats.get(chatId)!.keyVersion = 1;

        const restarted = await connect({ keyWaitMs: 0 });

        await expect(restarted.send(chatId, { text: 'rolled back' })).rejects.toMatchObject({
            code: 'stale_key_version',
        });
        const posts = node.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/messages'));
        expect(JSON.parse(posts.at(-1)!.body!.encryptData as string)).toMatchObject({ e: 2 });
    });

    it('refuses a chat without a signed log or without a key for the bot', async () => {
        const bot = await connect({ keyWaitMs: 0 });
        const unsigned = await node.chat(owner);
        node.chats.get(unsigned)!.roster = [];
        await expect(bot.send(unsigned, { text: 'x' })).rejects.toMatchObject({ code: 'chat_unverified' });

        const keyless = await node.chat(owner);
        node.chats.get(keyless)!.botKeys = [];
        await expect(bot.send(keyless, { text: 'x' })).rejects.toMatchObject({ code: 'key_unavailable' });
    });

    it('checks the content before anything leaves', async () => {
        const bot = await connect();

        await expect(bot.send(chatId, {})).rejects.toMatchObject({ code: 'invalid_content' });
        await expect(bot.send(chatId, { mentions: Array(51).fill(owner.userId), text: 'x' })).rejects.toThrow(
            'at most 50',
        );
        await expect(bot.send(chatId, { text: 'x'.repeat(300_000) })).rejects.toThrow('too long');
        expect(node.botMessages(chatId)).toEqual([]);
    });

    it('passes on a refusal of the node', async () => {
        const bot = await connect();
        node.scripted.push((r) => (r.method === 'POST' ? failure(423, 'license_read_only') : null));

        await expect(bot.send(chatId, { text: 'x' })).rejects.toBeInstanceOf(HushgardApiError);
    });

    it('edits and deletes its own messages', async () => {
        const bot = await connect();
        const sent = await bot.send(chatId, { text: 'draft' });

        await bot.edit(sent, { text: 'final', mentions: [owner.userId] });
        expect(node.read(chatId, node.botMessages(chatId)[0]!)).toMatchObject({ text: 'final' });

        await bot.delete(sent);
        expect(node.botMessages(chatId)).toEqual([]);
        expect((await store.load())!.sent).toEqual([]);
    });

    it('sends a file, keeps it through an edit, and a member can download it', async () => {
        const bot = await connect();
        const data = new TextEncoder().encode('build log');
        const sent = await bot.send(chatId, { file: { name: 'build.log', mime: 'text/plain', data } });
        const png = await bot.send(chatId, { file: { name: 'a.png', mime: 'image/png', data } });

        await bot.edit(sent, { text: 'the log' });

        const [log, image] = node.botMessages(chatId);
        expect([log!.kind, image!.kind]).toEqual(['file', 'media']);
        expect(png.id).toBe(image!.id);
        const payload = node.read(chatId, log!) as { attachment: IncomingMessage['attachment'] };
        const bytes = await bot.download({ chatId, keyVersion: 1, attachment: payload.attachment });
        expect(new TextDecoder().decode(bytes)).toBe('build log');
        const post = node.requests.find((r) => r.method === 'POST' && r.path.endsWith('/messages'))!;
        expect(post.body!.attachmentKeys).toEqual([payload.attachment!.objectKey]);
    });

    it('names a new file of an edit to the node', async () => {
        const bot = await connect();
        const sent = await bot.send(chatId, { text: 'x' });

        await bot.edit(sent, { file: { name: 'n', mime: 'text/plain', data: new Uint8Array([1]) } });

        const patch = node.requests.find((r) => r.method === 'PATCH')!;
        expect(patch.body!.attachmentKeys).toHaveLength(1);
    });

    it('refuses to download from a message without a file', async () => {
        const bot = await connect();

        await expect(bot.download({ chatId, keyVersion: 1 })).rejects.toMatchObject({ code: 'invalid_content' });
    });

    it('lists chats and members', async () => {
        const bot = await connect();

        expect((await bot.chats()).map((c) => c.id)).toEqual([chatId]);
        expect((await bot.members(chatId)).map((m) => m.name)).toEqual(['Olena', 'Mark', 'Deploy']);
    });

    it('keeps the values of the bot program', async () => {
        const bot = await connect();

        await bot.data.set('feed', ['a']);
        expect((await connect()).data.get('feed')).toEqual(['a']);
        await bot.data.delete('feed');
        expect((await connect()).data.get('feed')).toBeUndefined();
    });
});

describe('what a program with fields of its own needs', () => {
    it('sends a reply, a voice message and its own fields, with plain routing beside the ciphertext', async () => {
        const bot = await connect();
        const replyTo = { id: 'm1', text: 'earlier', authorId: member.userId };
        const data = new Uint8Array([1, 2]);

        await bot.send(chatId, {
            file: { name: 'v.m4a', mime: 'audio/mp4', data },
            voice: { duration: 3 },
            replyTo,
            extra: { external: { name: 'Alice' }, text: 'not this one' },
            text: 'listen',
            routing: { externalId: '@alice:x.test' },
        });
        await bot.send(chatId, { extra: { location: { lat: 1, lng: 2 } } });

        const [voice, location] = node.botMessages(chatId);
        expect(voice!.kind).toBe('voice');
        expect(node.read(chatId, voice!)).toMatchObject({
            text: 'listen',
            replyTo,
            voice: { duration: 3 },
            external: { name: 'Alice' },
        });
        expect(location!.kind).toBe('text');
        expect(node.read(chatId, location!)).toMatchObject({ location: { lat: 1, lng: 2 } });
        const post = node.requests.find((r) => r.method === 'POST' && r.path.endsWith('/messages'))!;
        expect(post.body).toMatchObject({ externalId: '@alice:x.test', kind: 'voice' });
    });

    it('keeps a waiting message until its handlers are done', async () => {
        const bot = await connect();
        const waiting: number[] = [];
        bot.onMessage(async () => {
            // Saves the state as it is while the handler runs: what a crash now would leave behind.
            await bot.data.set('seen', true);
            waiting.push((await store.load())!.pending.length);
        });
        start(bot);
        node.rotate(chatId, owner);
        const version = node.chats.get(chatId)!.keyVersion;
        const sealed = node.chats.get(chatId)!.botKeys.pop()!;
        node.say(chatId, member, { text: 'early' }, { version });
        await handled();
        expect(waiting).toEqual([]);

        node.chats.get(chatId)!.botKeys.push(sealed);
        node.emit('keys.rotated', chatId, { chatId, version });
        await handled();

        expect(waiting).toEqual([1]);
        expect((await store.load())!.pending).toEqual([]);
    });

    it('says which messages are view once, as the node does', async () => {
        const bot = await connect();
        const got: IncomingMessage[] = [];
        bot.onMessage((m) => {
            got.push(m);
        });
        start(bot);
        const viewOnce = { expiresAt: '2030-01-01T00:00:00Z', opened: false, gone: false };

        const wire = node.say(chatId, member, { text: 'secret' }, { silent: true });
        node.emit('message.new', chatId, { ...wire, viewOnce });
        node.say(chatId, member, { text: 'plain' });
        await handled();

        expect(got.map((m) => m.viewOnce)).toEqual([viewOnce, undefined]);
    });

    it('gives the whole verified payload, polls included', async () => {
        const bot = await connect();
        const got: IncomingMessage[] = [];
        bot.onMessage((m) => {
            got.push(m);
        });
        start(bot);

        node.say(chatId, member, { poll: { question: 'q', options: ['a'] } }, { kind: 'poll' });
        await handled();

        expect(got[0]!.payload).toEqual({ poll: { question: 'q', options: ['a'] } });
    });

    it('hands over every event of the node and keeps it until the handler is done', async () => {
        const bot = await connect();
        const got: string[] = [];
        let release = () => {};
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        bot.onEvent(async (event) => {
            got.push(event.type);
            if (event.type === 'message.reaction') await held;
        });
        start(bot);

        node.emit('message.reaction', chatId, { id: 'm', emoji: '+1' });
        await vi.waitFor(() => expect(got).toEqual(['message.reaction']));
        expect((await store.load())!.cursor).toBeLessThan(node.events.at(-1)!.cursor);
        release();
        await handled();

        bot.onEvent(() => {
            throw new Error('handler failed');
        });
        node.emit('typing', chatId, {});
        await handled();
        expect(errors.map(String)).toContain('Error: handler failed');
    });

    it('calls further routes of the node with the bot token', async () => {
        const bot = await connect();
        node.scripted.push((request) =>
            request.path === '/bridge/info' ? new Response(JSON.stringify({ orgId: 'o' })) : null,
        );

        await expect(bot.request('GET', '/bridge/info')).resolves.toEqual({ orgId: 'o' });
    });
});

describe('chats handled independently', () => {
    let other: string;

    beforeEach(async () => {
        other = await node.chat(owner, [member]);
    });

    /** A handler that holds the messages of the first chat until released. */
    function holding(bot: Bot) {
        const got: string[] = [];
        let release = () => {};
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        bot.onMessage(async (message) => {
            if (message.chatId === chatId) await held;
            got.push(message.text);
        });
        return { got, release };
    }

    it('keeps one chat going while another is held, and saves only what is all done', async () => {
        const bot = await connect({ perChat: true });
        const { got, release } = holding(bot);
        start(bot);

        node.say(chatId, member, { text: 'held 1' });
        node.say(other, member, { text: 'free 1' });
        node.say(chatId, member, { text: 'held 2' });
        node.say(other, member, { text: 'free 2' });
        await vi.waitFor(() => expect(got).toEqual(['free 1', 'free 2']));
        const before = node.events.find((e) => e.chatId === chatId && e.type === 'message.new')!.cursor;
        expect((await store.load())!.cursor).toBeLessThan(before);

        release();
        await handled();
        expect(got).toEqual(['free 1', 'free 2', 'held 1', 'held 2']);
    });

    it('tries a failing chat again on its own and says when it went through', async () => {
        const stalls: [string, string][] = [];
        const bot = await connect({
            perChat: true,
            onStalled: (chat, error) => stalls.push([chat, error === null ? 'ok' : (error as HushgardApiError).code]),
        });
        const got: string[] = [];
        bot.onMessage((message) => {
            got.push(message.text);
        });
        // More than the HTTP client absorbs by its own retries.
        let failures = 12;
        node.scripted.push((request) =>
            request.path === `/chats/${chatId}/keys` && failures-- > 0 ? failure(503, 'unavailable') : null,
        );
        start(bot);

        node.say(chatId, member, { text: 'first' });
        node.say(chatId, member, { text: 'second' });
        node.say(other, member, { text: 'elsewhere' });
        await handled();

        expect(got).toEqual(['elsewhere', 'first', 'second']);
        expect(stalls.at(-1)).toEqual([chatId, 'ok']);
        expect(stalls.slice(0, -1).every(([chat, code]) => chat === chatId && code === 'unavailable')).toBe(true);
    });

    it('takes up waiting messages and dropped events chat by chat', async () => {
        const bot = await connect({ perChat: true });
        const got: string[] = [];
        bot.onMessage((message) => {
            got.push(message.text);
        });
        const sealed = node.chats.get(chatId)!.botKeys.pop()!;
        start(bot);
        node.say(chatId, member, { text: 'waiting' });
        node.say(other, member, { text: 'seen' });
        await handled();
        await stopAll();

        node.chats.get(chatId)!.botKeys.push(sealed);
        const again = await connect({ perChat: true });
        again.onMessage((message) => {
            got.push(message.text);
        });
        start(again);
        await vi.waitFor(() => expect(got).toEqual(['seen', 'waiting']));

        node.say(other, member, { text: 'missed' }, { silent: true });
        node.gap = true;
        node.emit('typing', other, {});
        await vi.waitFor(() => expect(got).toEqual(['seen', 'waiting', 'missed']));
        await handled();
    });

    it('ends the run when the node no longer takes the token, wherever it shows', async () => {
        const bot = await connect({ perChat: true });
        bot.onMessage(() => undefined);
        node.scripted.push((request) =>
            request.path === `/chats/${chatId}/keys` ? failure(401, 'invalid_bot_token') : null,
        );
        const done = bot.start();
        node.say(chatId, member, { text: 'x' });

        await expect(done).rejects.toMatchObject({ status: 401 });
    });

    it('leaves what a chat far behind gets in the node log and reads it from there, losing nothing', async () => {
        const bot = await connect({ perChat: true, chatBacklog: 2 });
        const { got, release } = holding(bot);
        start(bot);

        for (let n = 1; n <= 6; n += 1) node.say(chatId, member, { text: `held ${n}` });
        node.say(other, member, { text: 'free 1' });
        await vi.waitFor(() => expect(got).toEqual(['free 1']));
        node.say(chatId, member, { text: 'held 7' });
        node.say(other, member, { text: 'free 2' });
        await vi.waitFor(() => expect(got).toEqual(['free 1', 'free 2']));

        release();
        await handled();
        expect(got.slice(2)).toEqual([1, 2, 3, 4, 5, 6, 7].map((n) => `held ${n}`));

        node.say(chatId, member, { text: 'after' });
        await vi.waitFor(() => expect(got.at(-1)).toBe('after'));
    });

    it('reads a chat from its messages when the log no longer holds what it fell behind on', async () => {
        const bot = await connect({ perChat: true, chatBacklog: 1 });
        const { got, release } = holding(bot);
        start(bot);
        node.say(chatId, member, { text: 'held 1' });
        node.say(chatId, member, { text: 'held 2' });
        await vi.waitFor(() => expect(node.requests.filter((r) => r.path === '/events').length).toBeGreaterThan(1));

        node.scripted.push((request) =>
            request.path === '/events' && request.query.get('timeout') === '0'
                ? json({ events: [], gap: true, cursor: node.events.at(-1)!.cursor })
                : null,
        );
        release();

        await vi.waitFor(() => expect(got).toEqual(['held 1', 'held 2']));
    });

    it('writes nothing from a handler that outlives a run that failed', async () => {
        const bot = await connect({ perChat: true });
        const { got, release } = holding(bot);
        node.scripted.push((request) =>
            request.path === `/chats/${other}/keys` ? failure(401, 'invalid_bot_token') : null,
        );
        const done = bot.start();
        node.say(chatId, member, { text: 'held' });
        await vi.waitFor(() => expect(node.requests.some((r) => r.path === `/chats/${chatId}/keys`)).toBe(true));
        node.say(other, member, { text: 'refused' });
        await expect(done).rejects.toMatchObject({ status: 401 });

        const saved = vi.spyOn(store, 'save');
        release();
        await vi.waitFor(() => expect(got).toEqual(['held']));
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(saved).not.toHaveBeenCalled();
    });

    it('stops without waiting for a chat that is held', async () => {
        const bot = await connect({ perChat: true });
        const { got } = holding(bot);
        const done = bot.start();
        node.say(chatId, member, { text: 'never' });
        node.say(other, member, { text: 'free' });
        await vi.waitFor(() => expect(got).toEqual(['free']));

        bot.stop();
        await done;
    });
});

describe('the event loop', () => {
    it.each(['chat.deleted', 'members.removed'])('accepts no older log or key of a chat after %s', async (type) => {
        const bot = await connect({ keyWaitMs: 0 });
        start(bot);
        node.rotate(chatId, owner);
        await bot.send(chatId, { text: 'under two' });

        node.emit(type, chatId, type === 'chat.deleted' ? { id: chatId } : { chatId, removed: node.botId });
        await handled();
        // The node serves the chat again, with its member log cut short.
        const chat = node.chats.get(chatId)!;
        const entry = chat.roster.pop()!;
        await expect(bot.send(chatId, { text: 'x' })).rejects.toMatchObject({ code: 'chat_unverified' });
        // And with the whole log but the old key as the newest.
        chat.roster.push(entry);
        chat.keyVersion = 1;
        await expect(bot.send(chatId, { text: 'x' })).rejects.toMatchObject({ code: 'stale_key_version' });
        const posts = node.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/messages'));
        expect(JSON.parse(posts.at(-1)!.body!.encryptData as string)).toMatchObject({ e: 2 });
    });

    it('forgets a chat it was removed from or that was deleted', async () => {
        const bot = await connect();
        start(bot);
        const other = await node.chat(owner);
        node.say(chatId, member, { text: 'x' });
        node.say(other, owner, { text: 'y' });
        await handled();

        node.emit('members.added', chatId, { chatId, added: [] });
        node.emit('chat.updated', chatId, { id: chatId });
        node.emit('chat.created', chatId, { id: chatId });
        node.emit('typing', chatId, {});
        node.emit('members.removed', chatId, { chatId, removed: member.userId });
        node.emit('members.removed', chatId, { chatId, removed: node.botId });
        node.emit('chat.deleted', other, { id: other });
        await handled();

        const state = (await store.load())!;
        expect(Object.values(state.chats).map((c) => [c.lastMessageId, c.lastSeq])).toEqual([
            [null, 0],
            [null, 0],
        ]);
    });

    it('catches up from the chats after events were dropped', async () => {
        const bot = await connect();
        const got: string[] = [];
        bot.onMessage((m) => {
            got.push(m.text);
        });
        start(bot);
        node.say(chatId, member, { text: 'seen' });
        await handled();
        const late = await node.chat(owner);
        node.say(late, owner, { text: 'history of a chat never read' }, { silent: true });
        await node.chat(owner);
        const missed = node.say(chatId, member, { text: 'missed' }, { silent: true });
        await bot.send(chatId, { text: 'own' });
        node.say(chatId, member, { text: 'missed too' }, { silent: true });

        node.gap = true;
        node.emit('keys.rotated', chatId, { chatId, version: 1 });
        await handled();

        expect(got).toEqual(['seen', 'missed', 'missed too']);
        const state = (await store.load())!;
        expect(state.handled).toContain(missed.id);
        expect(state.chats[late]!.lastSeq).toBe(1);
    });

    it('reports a chat it cannot catch up and goes on with the rest', async () => {
        const bot = await connect();
        start(bot);
        node.scripted.push((r) => (r.path.endsWith(`${chatId}/messages`) ? failure(403, 'not_a_member') : null));

        node.gap = true;
        node.emit('typing', chatId, {});
        await handled();

        expect(errors).toContainEqual(expect.objectContaining({ code: 'not_a_member' }));
    });

    it('reads an event again after the node failed, losing nothing', async () => {
        const bot = await connect();
        const got: string[] = [];
        bot.onMessage((m) => {
            got.push(m.text);
        });
        let failing = 7;
        node.scripted.push((r) => (r.path.endsWith('/roster') && failing-- > 0 ? failure(500, 'boom') : null));
        start(bot);

        node.say(chatId, member, { text: 'kept' });
        await vi.waitFor(() => expect(got).toEqual(['kept']));
        await handled();

        expect(errors.length).toBeGreaterThan(0);
    });

    it.each([
        ['the connection dropped while the node answered', new TypeError('terminated')],
        ['the request timed out', new DOMException('late', 'TimeoutError')],
        ['the store could not be written', Object.assign(new Error('no space'), { syscall: 'write' })],
    ])('reads an event again when %s', async (_name, fault) => {
        const bot = await connect();
        const got: string[] = [];
        bot.onMessage((m) => {
            got.push(m.text);
        });
        let failing = 1;
        node.scripted.push((r) => {
            if (!r.path.endsWith('/keys') || failing-- <= 0) return null;
            throw fault;
        });
        start(bot);

        node.say(chatId, member, { text: 'kept' });

        await vi.waitFor(() => expect(got).toEqual(['kept']));
    });

    it('keeps a waiting message when the retry fails for now', async () => {
        const chat = node.chats.get(chatId)!;
        node.rotate(chatId, owner);
        const sealed = chat.botKeys.pop()!;
        const bot = await connect();
        const got: string[] = [];
        bot.onMessage((m) => {
            got.push(m.text);
        });
        start(bot);
        node.say(chatId, member, { text: 'early' });
        await handled();
        await stopAll();

        chat.botKeys.push(sealed);
        let failing = 1;
        node.scripted.push((r) => (r.path.endsWith('/keys') && failing-- > 0 ? failure(500, 'boom') : null));
        const again = await connect();
        again.onMessage((m) => {
            got.push(m.text);
        });
        start(again);

        await vi.waitFor(() => expect(got).toEqual(['early']));
        expect(errors).toHaveLength(1);
    });

    it('stops with the error once the token is no longer taken', async () => {
        const bot = await connect();
        node.botToken = 'hgbot_rotated';

        await expect(bot.start()).rejects.toMatchObject({ status: 401, code: 'invalid_bot_token' });
    });

    it('goes on with a new token once it is set', async () => {
        const bot = await connect();
        node.botToken = 'hgbot_rotated';
        await expect(bot.start()).rejects.toMatchObject({
            message: expect.stringContaining('hushgard-bot set-token') as string,
        });
        await expect(bot.setToken('hgbot_typo')).rejects.toMatchObject({ status: 401 });

        await bot.setToken('hgbot_rotated');

        const got: string[] = [];
        bot.onMessage((m) => {
            got.push(m.text);
        });
        start(bot);
        node.say(chatId, member, { text: 'back' });
        await vi.waitFor(() => expect(got).toEqual(['back']));
        expect((await store.load())!.botToken).toBe('hgbot_rotated');
    });

    it('stops with the error when the token dies while it waits', async () => {
        const bot = await connect();
        const done = bot.start();
        await vi.waitFor(() => expect(node.requests.some((r) => r.path === '/events')).toBe(true));
        node.botToken = 'hgbot_rotated';
        node.emit('typing', chatId, {});

        await expect(done).rejects.toMatchObject({ status: 401 });
    });

    it.each(['pending', 'revoked'] as const)('stops without retrying while the bot is %s', async (status) => {
        const bot = await connect();
        node.botStatus = status;

        await expect(bot.start()).rejects.toMatchObject({
            code: 'bot_not_active',
            message: expect.stringContaining('organization admin has to endorse') as string,
        });

        expect(node.requests.filter((r) => r.path === '/events')).toHaveLength(1);
        expect(errors).toEqual([]);
    });

    it('stops when the endorsement is lost while it runs, and takes up the same event later', async () => {
        const bot = await connect();
        const got: string[] = [];
        bot.onMessage((m) => {
            got.push(m.text);
        });
        const done = bot.start();
        await vi.waitFor(() => expect(node.requests.some((r) => r.path === '/events')).toBe(true));
        // The page with the event arrives, and reading its chat is refused.
        node.scripted.push((r) => (r.path.endsWith('/roster') ? failure(403, 'bot_not_active') : null));
        node.say(chatId, member, { text: 'held' });

        await expect(done).rejects.toMatchObject({ code: 'bot_not_active' });
        expect((await store.load())!.cursor).toBeLessThan(node.events.at(-1)!.cursor);
        expect(got).toEqual([]);

        node.scripted.length = 0;
        const again = await connect();
        again.onMessage((m) => {
            got.push(m.text);
        });
        start(again);
        await vi.waitFor(() => expect(got).toEqual(['held']));
    });

    it('keeps the cursor when the token is withdrawn while an event is handled', async () => {
        const bot = await connect();
        const done = bot.start();
        await vi.waitFor(() => expect(node.requests.some((r) => r.path === '/events')).toBe(true));
        node.scripted.push((r) => (r.path.endsWith('/roster') ? failure(401, 'invalid_bot_token') : null));
        node.say(chatId, member, { text: 'held' });

        await expect(done).rejects.toMatchObject({ status: 401 });
        expect((await store.load())!.cursor).toBe(0);
    });

    it('stops catching up as soon as the bot is not active', async () => {
        const bot = await connect();
        node.scripted.push((r) => (r.path.endsWith('/messages') ? failure(403, 'bot_not_active') : null));
        node.gap = true;
        node.emit('typing', chatId, {});

        await expect(bot.start()).rejects.toMatchObject({ code: 'bot_not_active' });
        expect(errors).toEqual([]);
    });

    it('says what to do when a send is refused for the same reason', async () => {
        const bot = await connect({ keyWaitMs: 0 });
        node.botStatus = 'pending';

        await expect(bot.send(chatId, { text: 'x' })).rejects.toMatchObject({ code: 'bot_not_active' });
    });

    it('starts only once, and reports a command list the node refused', async () => {
        node.scripted.push((r) => (r.path === '/commands' ? failure(423, 'license_read_only') : null));
        const bot = await connect();
        start(bot);

        await expect(bot.start()).rejects.toThrow('already running');
        await vi.waitFor(() => expect(errors).toContainEqual(expect.objectContaining({ code: 'license_read_only' })));
    });

    it('warns through the process when no error handler is given', async () => {
        const warned = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
        node.scripted.push((r) => (r.path === '/commands' ? failure(423, 'license_read_only') : null));
        const bot = await connect({ onError: undefined });
        start(bot);

        await vi.waitFor(() => expect(warned).toHaveBeenCalled());
        warned.mockRestore();
    });

    it('works with the default options', async () => {
        const bot = await Bot.connect({ store, fetch: node.fetch });
        const got: string[] = [];
        bot.onMessage((m) => {
            got.push(m.text);
        });
        start(bot);
        node.say(chatId, member, { text: 'x' });
        await handled();

        expect(got).toEqual(['x']);
    });
});
