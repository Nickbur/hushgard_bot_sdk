/**
 * Hushgard bot SDK: a bot account with keys of its own that reads and writes end-to-end encrypted chats from your
 * server (PROTOCOL.md of @nickbur/hushgard-crypto, sections 3 to 5, 12 and 13).
 */
export { Bot } from './bot.js';
export type {
    ActionContext,
    BotOptions,
    CommandContext,
    CommandSpec,
    Content,
    MessageRef,
    OutgoingContent,
    Rejected,
    Sender,
    SentMessage,
} from './bot.js';
export { registerBot, fingerprint } from './register.js';
export type { RegisterOptions, Registered } from './register.js';
export { setBotToken } from './token.js';
export type { SetTokenOptions } from './token.js';
export { MemoryStore } from './store.js';
export type { BotState, BotStore } from './store.js';
export { FileStore } from './fileStore.js';
export { pinOnFirstUse } from './trust.js';
export type { KeyChange, KeyVerifier } from './trust.js';
export { ACTION_LIMITS, escapeMarkdown } from './content.js';
export { MAX_FILE_BYTES } from './files.js';
export type { MessagesQuery } from './api.js';
export type { RequestOptions } from './http.js';
export type { FileInput } from './files.js';
export { HushgardApiError, HushgardBotError } from './errors.js';
export type { BotErrorCode } from './errors.js';
export type { RejectReason } from './incoming.js';
export type {
    ActionSpec,
    AttachmentRef,
    Author,
    BotStatus,
    ButtonAction,
    ChatMember,
    ChatSummary,
    IncomingMessage,
    MenuAction,
    NodeEvent,
    ReplyRef,
    ViewOnce,
} from './types.js';
