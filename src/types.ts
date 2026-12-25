import type { PublicIdentity } from '@nickbur/hushgard-crypto';
import type { RosterRole, SignedRosterEntry } from '@nickbur/hushgard-crypto/roster';
import type { RoomKeyStatement } from '@nickbur/hushgard-crypto';

/** What the node's bot API sends and takes (the parts the SDK reads). */

/** The state of a view once message, as the node tells it. A bot is normally served none. */
export interface ViewOnce {
    expiresAt: string;
    opened: boolean;
    gone: boolean;
}

export interface WireMessage {
    id: string;
    chatId: string;
    seq: number;
    threadParentId: string | null;
    authorId: string;
    /** Null once deleted. */
    encryptData: string | null;
    kind: string;
    edited: boolean;
    deleted: boolean;
    createdAt: string;
    viewOnce?: ViewOnce;
}

/** One entry of the bot's event stream. */
export interface NodeEvent {
    cursor: number;
    type: string;
    chatId: string;
    createdAt: string;
    data: Record<string, unknown>;
}

export interface EventPage {
    events: NodeEvent[];
    cursor: number;
    /** Events after the cursor asked for were dropped unread. */
    gap: boolean;
}

export type ChatType = 'group' | 'channel' | 'dm' | 'high_security';

export interface ChatSummary {
    id: string;
    type: ChatType;
    name: string | null;
    topic: string | null;
    archived: boolean;
    keyVersion: number;
    keyRotationDue: boolean;
}

export interface ChatMember {
    userId: string;
    role: string;
    bot: boolean;
    name: string | null;
}

export interface ChatDetail extends ChatSummary {
    members: ChatMember[];
}

export interface ServedKeys {
    version: number;
    rotationDue: boolean;
    keys: { version: number; wrappedKey: string; keyPublicKeyId: string; statement: RoomKeyStatement }[];
}

export type BotStatus = 'pending' | 'active' | 'revoked';

export interface BotProfile {
    orgId: string;
    bot: {
        botId: string;
        name: string;
        status: BotStatus;
        /** The key in use; null until the program registers. */
        key: { identity: { publicKeyId: string } } | null;
    };
}

export interface Registration {
    botId: string;
    orgId: string;
    name: string;
    expiresAt: string;
}

export type OwnPublicKey = Omit<PublicIdentity, 'userId'>;

export interface RosterPage {
    entries: SignedRosterEntry[];
}

/** A file named by a message (PROTOCOL.md sections 5 and 5.1). The reference travels inside the ciphertext. */
export interface AttachmentRef {
    objectKey: string;
    name: string;
    mime: string;
    size: number;
    parts?: number;
    thumbKey?: string;
    hash?: string;
    thumbHash?: string;
    /** The file's own key, on streamed files. */
    key?: string;
    stream?: { v: 1; header: string; chunkSize: number };
}

export interface ReplyRef {
    id: string;
    text: string;
    authorId: string;
}

export interface ButtonAction {
    type: 'button';
    id: string;
    label: string;
    value?: string;
    style?: 'primary' | 'danger';
}

export interface MenuAction {
    type: 'menu';
    id: string;
    label: string;
    options: { label: string; value: string }[];
}

/** A button or menu under a bot's message. The app renders it; the node never sees it. */
export type ActionSpec = ButtonAction | MenuAction;

/** What is encrypted in a message, as the Hushgard apps write and read it. */
export interface MessagePayload {
    text?: string;
    attachment?: AttachmentRef;
    replyTo?: ReplyRef;
    voice?: { duration: number };
    mentions?: string[];
    actions?: ActionSpec[];
}

export interface Author {
    userId: string;
    role: RosterRole;
    /** A program: the organization's AI or another bot. */
    isBot: boolean;
}

/** A message whose author signature and membership were verified. */
export interface IncomingMessage {
    id: string;
    chatId: string;
    seq: number;
    threadParentId: string | null;
    kind: string;
    text: string;
    attachment?: AttachmentRef;
    replyTo?: ReplyRef;
    voice?: { duration: number };
    mentions: string[];
    actions: ActionSpec[];
    /** The whole verified payload, for fields the SDK does not read itself. Its author wrote every one of them. */
    payload: Record<string, unknown>;
    author: Author;
    /** The chat key version it is encrypted under. */
    keyVersion: number;
    createdAt: string;
    edited: boolean;
    /** Set on a view once message: don't keep or pass on its content. */
    viewOnce?: ViewOnce;
}
