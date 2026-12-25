import { randomUUID } from 'node:crypto';
import { escapeMarkdown, type ActionContext, type Bot, type CommandContext } from '@nickbur/hushgard-bot-sdk';
import { scriptRunner, webhookRunner, type DeployRequest, type DeployRunner } from './runners.ts';

/**
 * `/deploy <environment>` asks with a Confirm button; a confirmed deploy runs on the bot's server and reports in the
 * thread. Only the listed people may ask or confirm, each with the key the operator checked.
 */

export interface Deployer {
    userId: string;
    /** The fingerprint from that person's Security page in the app, without spaces. */
    keyId: string;
}

export interface DeployConfig {
    environments: string[];
    deployers: Deployer[];
    run: DeployRunner;
    /** How long a request waits for its confirmation. */
    openMs: number;
    report: (message: string) => void;
}

interface OpenRequest {
    environment: string;
    requestedBy: string;
    expiresAt: number;
}

const OPEN_KEY = 'deploy:open';
const OPEN_MS = 10 * 60_000;
const OUTPUT_SHOWN = 1_500;
const ENVIRONMENT = /^[a-z0-9_-]{1,32}$/;

/** `DEPLOYERS`: `userId:fingerprint` pairs, separated by commas. */
export function parseDeployers(value: string): Deployer[] {
    return value
        .split(',')
        .map((pair) => pair.trim())
        .filter(Boolean)
        .map((pair) => {
            const [userId = '', key = ''] = pair.split(':');
            const keyId = key.replaceAll(' ', '').toLowerCase();
            if (!userId || !/^[0-9a-f]{64}$/.test(keyId)) {
                throw new Error(`DEPLOYERS holds userId:fingerprint pairs, not "${pair}"`);
            }
            return { userId: userId.trim(), keyId };
        });
}

/** For `Bot.connect`: these people are never trusted on first use. */
export function trustedKeys(deployers: Deployer[]): Record<string, string[]> {
    const keys: Record<string, string[]> = {};
    for (const { userId, keyId } of deployers) (keys[userId] ??= []).push(keyId);
    return keys;
}

export function deployConfig(env: NodeJS.ProcessEnv, report: DeployConfig['report']): DeployConfig {
    const environments = (env.DEPLOY_ENVS ?? '')
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean);
    if (!environments.length || !environments.every((name) => ENVIRONMENT.test(name))) {
        throw new Error('Set DEPLOY_ENVS to names of letters, digits, - and _, separated by commas');
    }
    const deployers = parseDeployers(env.DEPLOYERS ?? '');
    const timeoutMs = Number(env.DEPLOY_TIMEOUT_SECONDS ?? 900) * 1000;
    let run: DeployRunner;
    if (env.DEPLOY_COMMAND) run = scriptRunner(env.DEPLOY_COMMAND, timeoutMs);
    else if (env.DEPLOY_WEBHOOK_URL) {
        run = webhookRunner(env.DEPLOY_WEBHOOK_URL, { secret: env.DEPLOY_WEBHOOK_SECRET, timeoutMs });
    } else throw new Error('Set DEPLOY_COMMAND or DEPLOY_WEBHOOK_URL');
    return { environments, deployers, run, openMs: OPEN_MS, report };
}

/** The last part of a script's output, as a code block it can't break out of. */
function outputBlock(output: string): string {
    const tail = output.trim().slice(-OUTPUT_SHOWN).replaceAll('```', "'''");
    return tail ? `\n\`\`\`\n${tail}\n\`\`\`` : '';
}

const nameOf = (context: CommandContext | ActionContext) => escapeMarkdown(context.user.name ?? context.user.userId);

export function setUpDeployBot(bot: Bot, config: DeployConfig): { idle: () => Promise<void> } {
    const allowed = new Set(config.deployers.map((d) => d.userId));
    /** Environments being deployed now. */
    const running = new Map<string, Promise<void>>();

    const openRequests = () => bot.data.get<Record<string, OpenRequest>>(OPEN_KEY) ?? {};
    const store = (requests: Record<string, OpenRequest>) => bot.data.set(OPEN_KEY, requests);

    const refusal = async (context: CommandContext | ActionContext): Promise<boolean> => {
        if (allowed.has(context.user.userId)) return false;
        await context.reply({ text: `You can't deploy from here. Your user id: ${context.user.userId}` });
        return true;
    };

    bot.command('deploy', { description: 'Deploy an environment', usage: '/deploy <environment>' }, async (context) => {
        if (await refusal(context)) return;
        const environment = context.args.trim();
        if (!config.environments.includes(environment)) {
            await context.reply({ text: `Usage: /deploy ${config.environments.join(' or ')}` });
            return;
        }
        const sent = await context.reply({
            text: `Deploy **${environment}**? Asked by ${nameOf(context)}.`,
            actions: [
                { type: 'button', id: 'deploy:confirm', label: 'Confirm', value: environment, style: 'primary' },
                { type: 'button', id: 'deploy:cancel', label: 'Cancel', value: environment },
            ],
        });
        const now = Date.now();
        const requests = Object.entries(openRequests()).filter(([, r]) => r.expiresAt > now);
        const request = { environment, requestedBy: context.user.userId, expiresAt: now + config.openMs };
        await store({ ...Object.fromEntries(requests), [sent.id]: request });
    });

    /** The request behind a click, taken off the open list; null once it was answered or ran out. */
    const take = async (context: ActionContext): Promise<OpenRequest | null> => {
        const requests = openRequests();
        const request = requests[context.messageId];
        delete requests[context.messageId];
        await store(requests);
        if (request && request.expiresAt > Date.now()) return request;
        await context.update({ text: 'This deploy request has expired. Run /deploy again.' });
        return null;
    };

    const execute = async (context: ActionContext, request: DeployRequest): Promise<void> => {
        const started = Date.now();
        const seconds = () => Math.round((Date.now() - started) / 1000);
        let report: string;
        try {
            const output = await config.run(request);
            report = `Deployed **${request.environment}** in ${seconds()} s.${outputBlock(output)}`;
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            report = `Deploy of **${request.environment}** failed after ${seconds()} s.${outputBlock(reason)}`;
        }
        await context.reply({ text: report });
    };

    bot.action('deploy:confirm', async (context) => {
        if (await refusal(context)) return;
        const environment = context.value!;
        if (running.has(environment)) {
            await context.reply({ text: `A deploy of **${environment}** is already running.` });
            return;
        }
        const request = await take(context);
        if (!request) return;
        await context.update({ text: `Deploying **${environment}**, confirmed by ${nameOf(context)}.` });
        // Not awaited: a deploy takes minutes and the bot goes on listening.
        const job = execute(context, {
            id: randomUUID(),
            environment: request.environment,
            requestedBy: request.requestedBy,
            confirmedBy: context.user.userId,
        })
            .catch((error: unknown) => config.report(`warning: deploy report not sent: ${String(error)}`))
            .finally(() => running.delete(environment));
        running.set(environment, job);
    });

    bot.action('deploy:cancel', async (context) => {
        if (await refusal(context)) return;
        const request = await take(context);
        if (!request) return;
        await context.update({ text: `Deploy of **${request.environment}** cancelled by ${nameOf(context)}.` });
    });

    return {
        /** Resolves when no deploy is running: for a clean shutdown. */
        idle: async () => {
            await Promise.all(running.values());
        },
    };
}
