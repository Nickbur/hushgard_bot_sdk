import { setTimeout as delay } from 'node:timers/promises';
import { HushgardApiError } from './errors.js';

/** JSON over HTTPS to the node: bearer of the bot token, with retries that respect `Retry-After`. */

export interface HttpOptions {
    baseUrl: string;
    token: () => string | null;
    fetch?: typeof fetch;
    /** Waits between retries; tests replace it. */
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface RequestOptions {
    body?: unknown;
    query?: Record<string, string | number | undefined>;
    signal?: AbortSignal;
    timeoutMs?: number;
    /** A repeat does no harm (reads, and writes with a fixed id). */
    idempotent?: boolean;
}

export const DEFAULT_TIMEOUT_MS = 30_000;
const ATTEMPTS = 5;
const MAX_WAIT_MS = 5 * 60_000;
const BASE_WAIT_MS = 1_000;

/** Exponential wait with jitter, so bots restarted together don't all knock at once. */
export function backoffMs(attempt: number, capMs = 60_000): number {
    const full = Math.min(capMs, BASE_WAIT_MS * 2 ** attempt);
    return Math.round(full / 2 + Math.random() * (full / 2));
}

export const sleep = async (ms: number, signal?: AbortSignal): Promise<void> => {
    await delay(ms, undefined, signal ? { signal } : {});
};

function retryAfterMs(res: Response): number | null {
    const value = res.headers.get('retry-after');
    if (value === null) return null;
    const seconds = Number(value);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, MAX_WAIT_MS) : null;
}

async function errorOf(res: Response): Promise<HushgardApiError> {
    const text = await res.text().catch(() => '');
    let body: { code?: unknown; message?: unknown } = {};
    try {
        body = JSON.parse(text) as typeof body;
    } catch {
        // A proxy's HTML error page: the status says enough.
    }
    const code = typeof body.code === 'string' ? body.code : `http_${res.status}`;
    const message = typeof body.message === 'string' ? body.message : `The node answered ${res.status}`;
    return new HushgardApiError(res.status, code, message);
}

export class Http {
    private readonly options: HttpOptions;

    constructor(options: HttpOptions) {
        this.options = options;
    }

    async request<T>(method: string, path: string, request: RequestOptions = {}): Promise<T> {
        const { signal, idempotent = method === 'GET' } = request;
        const wait = this.options.sleep ?? sleep;
        for (let attempt = 0; ; attempt += 1) {
            const last = attempt >= ATTEMPTS - 1;
            let res: Response;
            try {
                res = await this.send(method, path, request);
            } catch (error) {
                if (signal?.aborted || last || !idempotent) throw error;
                await wait(backoffMs(attempt), signal);
                continue;
            }
            if (res.ok) {
                if (res.status === 204) return undefined as T;
                return (await res.json()) as T;
            }
            const after = retryAfterMs(res);
            // A refusal for rate or load changed nothing, so any request may be repeated.
            const refused = res.status === 429 || (res.status === 503 && after !== null);
            const flaky = idempotent && [502, 503, 504].includes(res.status);
            if (last || (!refused && !flaky)) throw await errorOf(res);
            await res.body?.cancel();
            await wait(after ?? backoffMs(attempt), signal);
        }
    }

    private send(method: string, path: string, request: RequestOptions): Promise<Response> {
        const url = new URL(this.options.baseUrl + path);
        for (const [name, value] of Object.entries(request.query ?? {})) {
            if (value !== undefined) url.searchParams.set(name, String(value));
        }
        const headers: Record<string, string> = {};
        const token = this.options.token();
        if (token) headers.authorization = `Bot ${token}`;
        if (request.body !== undefined) headers['content-type'] = 'application/json';
        const timeout = AbortSignal.timeout(request.timeoutMs ?? DEFAULT_TIMEOUT_MS);
        const send = this.options.fetch ?? fetch;
        return send(url, {
            method,
            headers,
            body: request.body === undefined ? undefined : JSON.stringify(request.body),
            signal: request.signal ? AbortSignal.any([request.signal, timeout]) : timeout,
            redirect: 'error',
        });
    }
}
