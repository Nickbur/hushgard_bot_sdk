/** The node answered with an error: its `{ code, message }` contract and the HTTP status. */
export class HushgardApiError extends Error {
    readonly status: number;
    readonly code: string;

    constructor(status: number, code: string, message: string) {
        super(message);
        this.name = 'HushgardApiError';
        this.status = status;
        this.code = code;
    }
}

export type BotErrorCode =
    /** The store holds no registered bot: run `hushgard-bot register` first. */
    | 'not_registered'
    /** No organization admin vouches for the bot's key: the node serves it nothing of any chat. */
    | 'bot_not_active'
    /** The store holds another bot than the registration token names. */
    | 'store_in_use'
    /** The store file does not open with this passphrase, or is damaged. */
    | 'store_locked'
    /** No verified key of this chat version: nobody has sealed it to the bot yet. */
    | 'key_unavailable'
    /** Someone left the chat and no member has made the next key yet. */
    | 'key_rotation_due'
    /** The chat's signed member log failed its check. */
    | 'chat_unverified'
    /** What the caller asked to send does not fit the message format. */
    | 'invalid_content'
    /** A downloaded file is not the one its message names. */
    | 'file_mismatch'
    | 'file_too_large';

/** A refusal made by the SDK itself, before or after talking to the node. */
export class HushgardBotError extends Error {
    readonly code: BotErrorCode;

    constructor(code: BotErrorCode, message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = 'HushgardBotError';
        this.code = code;
    }
}
