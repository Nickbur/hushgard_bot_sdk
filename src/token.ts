import { BotApi, apiBase } from './api.js';
import { HushgardApiError, HushgardBotError } from './errors.js';
import type { BotState, BotStore } from './store.js';
import type { BotProfile } from './types.js';

/**
 * Replacing the bot token after an admin made a new one in the admin panel. The keys stay. The node is asked with
 * the new token first, so a mistyped one, or another bot's, never replaces the one in the store.
 */

export interface TokenCheckOptions {
    fetch?: typeof fetch;
    allowInsecureHttp?: boolean;
}

export interface SetTokenOptions extends TokenCheckOptions {
    store: BotStore;
    botToken: string;
}

/** What the node says about the bot that `botToken` belongs to, if it is the one in `state`, with the same key. */
export async function checkToken(state: BotState, botToken: string, options: TokenCheckOptions): Promise<BotProfile> {
    const api = new BotApi({
        baseUrl: apiBase(state.nodeUrl, options.allowInsecureHttp),
        token: () => botToken,
        fetch: options.fetch,
    });
    let profile: BotProfile;
    try {
        profile = await api.me();
    } catch (error) {
        if (!(error instanceof HushgardApiError && error.status === 401)) throw error;
        const message = 'The node does not take this token: copy the newest one from the admin panel';
        throw new HushgardApiError(401, error.code, message);
    }
    const { botId, key } = profile.bot;
    if (botId !== state.botId) {
        throw new HushgardBotError('store_in_use', 'This token belongs to another bot than the store holds');
    }
    if (key?.identity.publicKeyId !== state.identity.publicKeyId) {
        throw new HushgardBotError(
            'not_registered',
            "The store's key is not the bot's key any more: register again with a registration token",
        );
    }
    return profile;
}

/** Store a new token for the registered bot. Stop the bot first: a running one writes its own state over this. */
export async function setBotToken(options: SetTokenOptions): Promise<{ botId: string; name: string }> {
    const { store, botToken } = options;
    const state = await store.load();
    if (!state) throw new HushgardBotError('not_registered', 'Register the bot first: hushgard-bot register');
    const { bot, orgId } = await checkToken(state, botToken, options);
    await store.save({ ...state, botToken, name: bot.name, orgId });
    return { botId: bot.botId, name: bot.name };
}
