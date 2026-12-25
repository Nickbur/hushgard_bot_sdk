import { describe, expect, it } from 'vitest';
import {
    actionAccepts,
    checkActions,
    escapeMarkdown,
    parseActionPayload,
    parseCommandPayload,
    parseMessagePayload,
} from './content.js';
import { HushgardBotError } from './errors.js';
import type { ActionSpec } from './types.js';

const button: ActionSpec = { type: 'button', id: 'ok', label: 'OK', style: 'primary' };
const menu: ActionSpec = { type: 'menu', id: 'env', label: 'Env', options: [{ label: 'Prod', value: 'prod' }] };

describe('checkActions', () => {
    it('accepts buttons and menus within the limits', () => {
        expect(() => checkActions([button, menu])).not.toThrow();
    });

    it.each<[string, ActionSpec[]]>([
        ['too many', Array.from({ length: 11 }, (_, i) => ({ ...button, id: `b${i}` }))],
        ['no id', [{ ...button, id: '' }]],
        ['the same id twice', [button, button]],
        ['a long label', [{ ...button, label: 'x'.repeat(81) }]],
        ['an empty value', [{ ...button, value: '' }]],
        ['a menu without options', [{ ...menu, options: [] }]],
        ['too many options', [{ ...menu, options: Array(26).fill({ label: 'a', value: 'b' }) }]],
        ['an option without a value', [{ ...menu, options: [{ label: 'a', value: '' }] }]],
    ])('refuses %s', (_name, actions) => {
        expect(() => checkActions(actions)).toThrow(HushgardBotError);
    });
});

describe('actionAccepts', () => {
    it('takes what the button or the menu offered', () => {
        expect(actionAccepts(button, null)).toBe(true);
        expect(actionAccepts(button, 'forged')).toBe(false);
        expect(actionAccepts({ ...button, value: 'v' }, 'v')).toBe(true);
        expect(actionAccepts(menu, 'prod')).toBe(true);
        expect(actionAccepts(menu, null)).toBe(false);
    });
});

const sentAt = '2026-01-02T03:04:05.000Z';
const at = Date.parse(sentAt);

describe('payloads of commands and clicks', () => {
    it('reads a command, with no arguments by default', () => {
        const command = parseCommandPayload({ botId: 'b', command: 'go', sentAt });

        expect(command).toEqual({ botId: 'b', command: 'go', args: '', sentAt: at });
    });

    it.each([
        null,
        'x',
        [],
        { botId: 1, command: 'go', sentAt },
        { botId: 'b', command: 'go', args: 5, sentAt },
        { botId: 'b', command: 'go' },
        { botId: 'b', command: 'go', sentAt: 5 },
        { botId: 'b', command: 'go', sentAt: 'yesterday' },
    ])('refuses %j as a command', (payload) => {
        expect(parseCommandPayload(payload)).toBeNull();
    });

    it('reads a click, with no value by default', () => {
        expect(parseActionPayload({ botId: 'b', messageId: 'm', actionId: 'a', sentAt })).toEqual({
            botId: 'b',
            messageId: 'm',
            actionId: 'a',
            value: null,
            sentAt: at,
        });
    });

    it.each([
        3,
        { botId: 'b', actionId: 'a', sentAt },
        { botId: 'b', messageId: 'm', actionId: 'a', value: 2, sentAt },
        { botId: 'b', messageId: 'm', actionId: 'a' },
    ])('refuses %j as a click', (payload) => {
        expect(parseActionPayload(payload)).toBeNull();
    });
});

describe('parseMessagePayload', () => {
    it('takes each field only in its own shape', () => {
        const attachment = { objectKey: 'c/u/o', name: 'n', mime: 'm', size: 1 };
        const replyTo = { id: 'm', text: 't', authorId: 'a' };

        const parsed = parseMessagePayload({
            text: 'hi',
            attachment,
            replyTo,
            voice: { duration: 3, waveform: [] },
            mentions: ['a', 1],
            actions: [button, menu, { type: 'other', id: 'x', label: 'x' }, { type: 'button' }, 4],
            _p: 'AAAA',
        });

        expect(parsed).toEqual({
            text: 'hi',
            attachment,
            replyTo,
            voice: { duration: 3 },
            mentions: ['a'],
            actions: [button, menu],
        });
    });

    it('drops fields of the wrong shape', () => {
        const parsed = parseMessagePayload({ text: 5, attachment: {}, replyTo: null, voice: 1, mentions: 'a' });

        expect(parsed).toEqual({});
        expect(parseMessagePayload('text')).toEqual({});
    });
});

describe('escapeMarkdown', () => {
    it('keeps outside text from becoming formatting, links or mentions', () => {
        expect(escapeMarkdown('[a](http://x) *b* @c')).toBe('\\[a\\]\\(http://x\\) \\*b\\* \\@c');
    });
});
