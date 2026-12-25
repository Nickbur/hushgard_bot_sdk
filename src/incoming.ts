import {
    messageAuthorKeyId,
    messageKeyVersion,
    openMessage,
    verifyMessageAuthor,
    keyScope,
} from '@nickbur/hushgard-crypto';
import { parseMessagePayload } from './content.js';
import type { Rooms } from './rooms.js';
import type { KeyDirectory } from './trust.js';
import type { IncomingMessage, WireMessage } from './types.js';

/**
 * A message as it came from the node, opened and checked (PROTOCOL.md section 4): the signature by a trusted key of
 * the author it claims, and the author's membership by the signed log. Holding the room key proves neither.
 */

export type RejectReason =
    | 'undecryptable'
    | 'untrusted_key'
    | 'bad_signature'
    | 'not_member'
    /** A command or click older than the bot accepts. */
    | 'stale'
    | 'unknown_command'
    | 'unknown_action'
    | 'malformed';

export type Opened =
    | { status: 'ok'; message: IncomingMessage; payload: unknown }
    /** The key version isn't sealed to the bot yet. */
    | { status: 'waiting' }
    | { status: 'rejected'; reason: RejectReason };

const rejected = (reason: RejectReason): Opened => ({ status: 'rejected', reason });

/** The author's fields, without the padding the format adds. */
function fieldsOf(payload: unknown): Record<string, unknown> {
    if (typeof payload !== 'object' || !payload) return {};
    const fields: Record<string, unknown> = { ...payload };
    delete fields._p;
    return fields;
}

export async function openIncoming(
    wire: WireMessage,
    encryptData: string,
    rooms: Rooms,
    directory: KeyDirectory,
): Promise<Opened> {
    let version: number | null;
    let authorKeyId: string;
    try {
        version = messageKeyVersion(encryptData);
        authorKeyId = messageAuthorKeyId(encryptData);
    } catch {
        return rejected('malformed');
    }
    if (!version) return rejected('malformed');
    const key = await rooms.key(wire.chatId, version);
    if (!key) return { status: 'waiting' };

    const at = { scope: keyScope('chat', wire.chatId, version), messageId: wire.id, authorId: wire.authorId };
    let opened: ReturnType<typeof openMessage<unknown>>;
    try {
        opened = openMessage(encryptData, key, at);
    } catch {
        return rejected('undecryptable');
    }
    const author = await directory.identity(authorKeyId);
    if (!author) return rejected('untrusted_key');
    if (!verifyMessageAuthor(opened, at, author)) return rejected('bad_signature');
    const member = await rooms.member(wire.chatId, wire.authorId);
    if (!member) return rejected('not_member');

    const payload = parseMessagePayload(opened.payload);
    const message: IncomingMessage = {
        id: wire.id,
        chatId: wire.chatId,
        seq: wire.seq,
        threadParentId: wire.threadParentId,
        kind: wire.kind,
        text: payload.text ?? '',
        attachment: payload.attachment,
        replyTo: payload.replyTo,
        voice: payload.voice,
        mentions: payload.mentions ?? [],
        actions: payload.actions ?? [],
        payload: fieldsOf(opened.payload),
        author: { userId: member.userId, role: member.role, isBot: Boolean(member.service) },
        keyVersion: version,
        createdAt: wire.createdAt,
        edited: wire.edited,
        ...(wire.viewOnce ? { viewOnce: wire.viewOnce } : {}),
    };
    return { status: 'ok', message, payload: opened.payload };
}
