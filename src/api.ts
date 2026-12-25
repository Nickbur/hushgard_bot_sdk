import type { PublicIdentity } from '@nickbur/hushgard-crypto';
import { HushgardApiError, HushgardBotError } from './errors.js';
import { Http, type HttpOptions, type RequestOptions } from './http.js';
import type {
    BotProfile,
    ChatDetail,
    ChatSummary,
    EventPage,
    OwnPublicKey,
    Registration,
    RosterPage,
    ServedKeys,
    WireMessage,
} from './types.js';

/** The node's bot API (`/v1/bot`), one method a route. */

export interface NewMessage {
    id: string;
    encryptData: string;
    kind: string;
    threadParentId?: string;
    mentions?: string[];
    attachmentKeys?: string[];
}

export interface MessagesQuery {
    after?: string;
    before?: string;
    limit?: number;
    threadParentId?: string;
    scope?: 'all';
    /** These messages only, ids separated by commas. */
    ids?: string;
}

const LOCAL_HOSTS = /^(localhost|127\.0\.0\.1|\[::1\]|.+\.(localhost|test))$/;

/**
 * The node's address as given to the bot, checked: the bot token travels with every request, so plain HTTP is
 * accepted only for a node on this machine.
 */
export function apiBase(nodeUrl: string, allowInsecureHttp = false): string {
    let url: URL;
    try {
        url = new URL(nodeUrl);
    } catch {
        throw new HushgardBotError('invalid_content', `Not a node address: ${nodeUrl}`);
    }
    const insecure = url.protocol === 'http:' && (allowInsecureHttp || LOCAL_HOSTS.test(url.hostname));
    if (url.protocol !== 'https:' && !insecure) {
        throw new HushgardBotError('invalid_content', 'The node address must start with https://');
    }
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}/v1/bot`;
}

const enc = encodeURIComponent;

const TOKEN_REFUSED =
    'The node no longer takes the bot token. If an admin replaced it in the admin panel, stop the bot and run ' +
    '`hushgard-bot set-token` with the new one. If the key was revoked, register again with a registration token.';

const NOT_ACTIVE =
    'The bot is not active: an organization admin has to endorse its key in the Hushgard app (compare it with ' +
    '`hushgard-bot fingerprint` first), then start the bot again.';

export class BotApi {
    private readonly http: Http;

    constructor(options: HttpOptions) {
        this.http = new Http(options);
    }

    /** Any route of the bot API, with the same errors as the ones below. */
    async request<T>(method: string, path: string, options?: RequestOptions): Promise<T> {
        try {
            return await this.http.request<T>(method, path, options);
        } catch (error) {
            // Someone has to act on these two, so the errors say what to do.
            if (error instanceof HushgardApiError && error.code === 'invalid_bot_token') {
                throw new HushgardApiError(error.status, error.code, TOKEN_REFUSED);
            }
            if (error instanceof HushgardApiError && error.code === 'bot_not_active') {
                throw new HushgardBotError('bot_not_active', NOT_ACTIVE, { cause: error });
            }
            throw error;
        }
    }

    registration(token: string): Promise<Registration> {
        return this.request('POST', '/registration', { body: { token }, idempotent: true });
    }

    /** Not repeated: the registration token works once. */
    register(token: string, identity: OwnPublicKey): Promise<{ botId: string; botToken: string }> {
        return this.request('POST', '/register', { body: { token, identity } });
    }

    me(signal?: AbortSignal): Promise<BotProfile> {
        return this.request('GET', '/me', { signal });
    }

    async setCommands(commands: { command: string; description: string; usage?: string }[]): Promise<void> {
        await this.request('PUT', '/commands', { body: { commands }, idempotent: true });
    }

    async chats(): Promise<ChatSummary[]> {
        return (await this.request<{ chats: ChatSummary[] }>('GET', '/chats')).chats;
    }

    chat(chatId: string): Promise<ChatDetail> {
        return this.request('GET', `/chats/${enc(chatId)}`);
    }

    keys(chatId: string): Promise<ServedKeys> {
        return this.request('GET', `/chats/${enc(chatId)}/keys`);
    }

    roster(chatId: string, after: number, limit: number): Promise<RosterPage> {
        return this.request('GET', `/chats/${enc(chatId)}/roster`, { query: { after, limit } });
    }

    async messages(chatId: string, query: MessagesQuery = {}): Promise<WireMessage[]> {
        const page = await this.request<{ messages: WireMessage[] }>('GET', `/chats/${enc(chatId)}/messages`, {
            query: { ...query },
        });
        return page.messages;
    }

    /** The message id is the caller's, so a repeat after a lost answer stores nothing twice. */
    send(chatId: string, message: NewMessage): Promise<WireMessage> {
        return this.request('POST', `/chats/${enc(chatId)}/messages`, { body: message, idempotent: true });
    }

    edit(
        chatId: string,
        messageId: string,
        body: { encryptData: string; mentions?: string[]; attachmentKeys?: string[] },
    ): Promise<WireMessage> {
        return this.request('PATCH', `/chats/${enc(chatId)}/messages/${enc(messageId)}`, {
            body,
            idempotent: true,
        });
    }

    async remove(chatId: string, messageId: string): Promise<void> {
        await this.request('DELETE', `/chats/${enc(chatId)}/messages/${enc(messageId)}`, { idempotent: true });
    }

    presign(chatId: string, byteSize: number): Promise<{ objectKey: string }> {
        return this.request('POST', '/uploads/presign', { body: { chatId, byteSize } });
    }

    async presignBatch(chatId: string, keys: { key: string; byteSize: number }[]): Promise<Record<string, string>> {
        const body = { chatId, keys };
        const reply = await this.request<{ urls: Record<string, string> }>('POST', '/uploads/presign-batch', {
            body,
            idempotent: true,
        });
        return reply.urls;
    }

    async downloadUrl(objectKey: string): Promise<string> {
        return (await this.request<{ getUrl: string }>('GET', `/uploads/${enc(objectKey)}/url`)).getUrl;
    }

    async identities(publicKeyIds: string[]): Promise<PublicIdentity[]> {
        const reply = await this.request<{ identities: PublicIdentity[] }>('GET', '/identities', {
            query: { ids: publicKeyIds.join(',') },
        });
        return reply.identities;
    }

    events(cursor: number, timeoutSeconds: number, signal?: AbortSignal): Promise<EventPage> {
        return this.request('GET', '/events', {
            query: { cursor, timeout: timeoutSeconds },
            signal,
            timeoutMs: (timeoutSeconds + 15) * 1000,
        });
    }
}
