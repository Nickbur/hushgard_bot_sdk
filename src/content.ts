import { HushgardBotError } from './errors.js';
import type { ActionSpec, AttachmentRef, MessagePayload, ReplyRef } from './types.js';

/** What travels inside an encrypted message: reading it, and checking what the bot is about to write. */

/** The limits the apps enforce on buttons and menus. */
export const ACTION_LIMITS = { actions: 10, id: 64, label: 80, value: 200, options: 25 } as const;
/** The node's caps on the ciphertext and on the people one message mentions. */
export const MAX_CIPHERTEXT = 256 * 1024;
export const MAX_MENTIONS = 50;
export const COMMAND_NAME = /^[a-z0-9_-]{1,32}$/;
export const COMMAND_TEXT_MAX = 200;
export const COMMANDS_MAX = 50;

const invalid = (message: string) => new HushgardBotError('invalid_content', message);

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const within = (value: unknown, max: number): value is string =>
    typeof value === 'string' && value.length > 0 && value.length <= max;

export function checkActions(actions: ActionSpec[]): void {
    if (actions.length > ACTION_LIMITS.actions) throw invalid(`At most ${ACTION_LIMITS.actions} buttons and menus`);
    const ids = new Set<string>();
    for (const action of actions) {
        if (!within(action.id, ACTION_LIMITS.id)) throw invalid('An action needs an id of 1 to 64 characters');
        if (ids.has(action.id)) throw invalid(`Two actions share the id "${action.id}"`);
        ids.add(action.id);
        if (!within(action.label, ACTION_LIMITS.label)) throw invalid('A label has 1 to 80 characters');
        if (action.type === 'button') {
            if (action.value !== undefined && !within(action.value, ACTION_LIMITS.value)) {
                throw invalid('A value has 1 to 200 characters');
            }
            continue;
        }
        const { options } = action;
        if (!options.length || options.length > ACTION_LIMITS.options) throw invalid('A menu has 1 to 25 options');
        const fits = options.every((o) => within(o.label, ACTION_LIMITS.label) && within(o.value, ACTION_LIMITS.value));
        if (!fits) throw invalid('A menu option needs a label (80 characters) and a value (200)');
    }
}

/** Is `value` what a click on this action may carry? A forged click can't bring its own. */
export function actionAccepts(action: ActionSpec, value: string | null): boolean {
    return action.type === 'button' ? value === (action.value ?? null) : action.options.some((o) => o.value === value);
}

export interface CommandPayload {
    botId: string;
    command: string;
    args: string;
    /** When the sender's app sent it, in ms: signed with the rest, unlike any time the node gives. */
    sentAt: number;
}

export interface ActionPayload {
    botId: string;
    messageId: string;
    actionId: string;
    value: string | null;
    sentAt: number;
}

/** `sentAt` is an ISO-8601 time; null for anything else. */
function sentTime(value: unknown): number | null {
    const time = typeof value === 'string' ? Date.parse(value) : NaN;
    return Number.isNaN(time) ? null : time;
}

export function parseCommandPayload(payload: unknown): CommandPayload | null {
    if (!isObject(payload)) return null;
    const { botId, command, args = '' } = payload;
    if (typeof botId !== 'string' || typeof command !== 'string' || typeof args !== 'string') return null;
    const sentAt = sentTime(payload.sentAt);
    return COMMAND_NAME.test(command) && sentAt !== null ? { botId, command, args, sentAt } : null;
}

export function parseActionPayload(payload: unknown): ActionPayload | null {
    if (!isObject(payload)) return null;
    const { botId, messageId, actionId, value = null } = payload;
    if (typeof botId !== 'string' || typeof messageId !== 'string' || typeof actionId !== 'string') return null;
    const sentAt = sentTime(payload.sentAt);
    if (sentAt === null || (value !== null && typeof value !== 'string')) return null;
    return { botId, messageId, actionId, value, sentAt };
}

const isAttachment = (value: unknown): value is AttachmentRef =>
    isObject(value) &&
    typeof value.objectKey === 'string' &&
    typeof value.name === 'string' &&
    typeof value.mime === 'string' &&
    typeof value.size === 'number';

const isReply = (value: unknown): value is ReplyRef =>
    isObject(value) &&
    typeof value.id === 'string' &&
    typeof value.text === 'string' &&
    typeof value.authorId === 'string';

function isAction(value: unknown): value is ActionSpec {
    if (!isObject(value) || typeof value.id !== 'string' || typeof value.label !== 'string') return false;
    if (value.type === 'button') return value.value === undefined || typeof value.value === 'string';
    return value.type === 'menu' && Array.isArray(value.options) && value.options.every(isObject);
}

/** A sender's app decides what is in a payload, so each field is taken only in the shape it should have. */
export function parseMessagePayload(payload: unknown): MessagePayload {
    if (!isObject(payload)) return {};
    const { text, attachment, replyTo, voice, mentions, actions } = payload;
    const out: MessagePayload = {};
    if (typeof text === 'string') out.text = text;
    if (isAttachment(attachment)) out.attachment = attachment;
    if (isReply(replyTo)) out.replyTo = replyTo;
    if (isObject(voice) && typeof voice.duration === 'number') out.voice = { duration: voice.duration };
    if (Array.isArray(mentions)) out.mentions = mentions.filter((m): m is string => typeof m === 'string');
    if (Array.isArray(actions)) out.actions = actions.filter(isAction);
    return out;
}

/** Characters CommonMark would read as formatting or links, for text that comes from outside (a feed, a ticket). */
export function escapeMarkdown(text: string): string {
    return text.replace(/[\\`*_{}[\]()<>#+!|~@-]/g, '\\$&');
}
