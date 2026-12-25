import { generateIdentity, initCrypto, publicIdentity } from '@nickbur/hushgard-crypto';
import { BotApi, apiBase } from './api.js';
import { HushgardBotError } from './errors.js';
import { newState, startOver, type BotState, type BotStore } from './store.js';

/**
 * Registration (PROTOCOL.md section 12.2): the bot makes an identity of its own on this machine, publishes the
 * public half with the one-time token an admin created, and gets its bot token. An admin then endorses the key in
 * the Hushgard app after comparing the fingerprint (section 12.3).
 */

export interface RegisterOptions {
    nodeUrl: string;
    registrationToken: string;
    store: BotStore;
    /** Make a new key instead of keeping the stored one, after a revocation or a lost machine. */
    newKey?: boolean;
    fetch?: typeof fetch;
    allowInsecureHttp?: boolean;
}

export interface Registered {
    botId: string;
    orgId: string;
    name: string;
    publicKeyId: string;
    fingerprint: string;
}

/** The key id in groups of four, as the app shows it. */
export function fingerprint(publicKeyId: string): string {
    return (publicKeyId.match(/.{1,4}/g) ?? []).join(' ');
}

export async function registerBot(options: RegisterOptions): Promise<Registered> {
    const { nodeUrl, registrationToken, store, newKey } = options;
    const api = new BotApi({
        baseUrl: apiBase(nodeUrl, options.allowInsecureHttp),
        token: () => null,
        fetch: options.fetch,
    });
    const { botId, orgId, name } = await api.registration(registrationToken);
    await initCrypto();
    const existing = await store.load();
    if (existing && existing.botId !== botId) {
        throw new HushgardBotError('store_in_use', 'This store belongs to another bot: use a store of its own');
    }
    const kept = existing && !newKey ? existing.identity : null;
    const identity = kept ?? generateIdentity(botId);
    let state: BotState;
    if (!existing) {
        state = { ...newState({ nodeUrl, botId, orgId, identity }), name };
        // Saved before registering: should the answer be lost, registering again offers the same key.
        await store.save(state);
    } else if (kept) {
        state = { ...existing, nodeUrl, orgId, name };
    } else {
        // A new key leaves every chat. Keys and messages of the old one go; what guards against replays stays.
        const chats = Object.entries(existing.chats).map(([chatId, record]) => [chatId, startOver(record)] as const);
        const pins = { ...existing.pins, [botId]: [identity.publicKeyId] };
        const fresh = { sent: [], pending: [], chats: Object.fromEntries(chats) };
        state = { ...existing, ...fresh, nodeUrl, orgId, name, identity, pins };
    }
    const { publicKeyId, ed25519Pub, xwingPub, keySig } = publicIdentity(identity);
    // A store that works is replaced only once the node has taken the registration.
    const { botToken } = await api.register(registrationToken, { publicKeyId, ed25519Pub, xwingPub, keySig });
    await store.save({ ...state, botToken });
    return { botId, orgId, name, publicKeyId, fingerprint: fingerprint(publicKeyId) };
}
