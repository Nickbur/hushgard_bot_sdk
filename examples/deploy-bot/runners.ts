import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { promisify } from 'node:util';

/** What a confirmed deploy runs on the bot's own server: a script, or a webhook. */

export interface DeployRequest {
    id: string;
    environment: string;
    /** User ids of who asked and who confirmed. */
    requestedBy: string;
    confirmedBy: string;
}

/** Resolves with what to show in the chat; rejects with what went wrong. */
export type DeployRunner = (request: DeployRequest) => Promise<string>;

const run = promisify(execFile);

/** The bot's own secrets stay out of the script's environment. */
export function scriptEnv(env: NodeJS.ProcessEnv, request: DeployRequest): NodeJS.ProcessEnv {
    const rest = Object.entries(env).filter(([name]) => !name.startsWith('HUSHGARD_'));
    return {
        ...Object.fromEntries(rest),
        DEPLOY_REQUEST_ID: request.id,
        DEPLOY_REQUESTED_BY: request.requestedBy,
        DEPLOY_CONFIRMED_BY: request.confirmedBy,
    };
}

/** Runs `script <environment>` without a shell, so nothing typed in the chat is ever interpreted. */
export function scriptRunner(script: string, timeoutMs: number): DeployRunner {
    return async (request) => {
        try {
            const { stdout } = await run(script, [request.environment], {
                env: scriptEnv(process.env, request),
                timeout: timeoutMs,
                maxBuffer: 10 * 1024 * 1024,
            });
            return stdout;
        } catch (error) {
            const { message, stdout = '', stderr = '' } = error as Error & { stdout?: string; stderr?: string };
            throw new Error(`${stdout}${stderr}`.trim() || message, { cause: error });
        }
    };
}

/** POSTs the request as JSON; with a secret, the body is signed in `x-signature-256` (HMAC-SHA256). */
export function webhookRunner(
    url: string,
    { secret, timeoutMs, send = fetch }: { secret?: string; timeoutMs: number; send?: typeof fetch },
): DeployRunner {
    return async (request) => {
        const body = JSON.stringify(request);
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (secret) headers['x-signature-256'] = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
        const res = await send(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) throw new Error(`the deploy webhook answered ${res.status}`);
        return '';
    };
}
