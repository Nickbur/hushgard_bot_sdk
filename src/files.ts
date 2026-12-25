import {
    FILE_STREAM_CHUNK,
    createFileDecryptor,
    createFileEncryptor,
    createFileHashCheck,
    decryptFile,
    newFileKey,
} from '@nickbur/hushgard-crypto';
import type { BotApi } from './api.js';
import { HushgardBotError } from './errors.js';
import { backoffMs, sleep } from './http.js';
import type { AttachmentRef } from './types.js';

/**
 * Files in the streamed format (PROTOCOL.md section 5.1): every file has its own key, travels in 4 MiB parts, and
 * no plaintext is handed out before the whole file matched the hash its message carries.
 */

/** The apps' and the node's default cap for one file. */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_PARTS = 1024;
/** What the secretstream adds to each part. */
const PART_OVERHEAD = 17;
/** The node signs at most this many part addresses a request. */
const URL_BATCH = 64;
const PUT_ATTEMPTS = 3;

export interface FileInput {
    name: string;
    mime: string;
    data: Uint8Array;
}

export interface Transfer {
    api: BotApi;
    fetch?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
    maxBytes?: number;
}

const tooLarge = () => new HushgardBotError('file_too_large', 'The file is larger than the limit');
const mismatch = (cause?: unknown) =>
    new HushgardBotError('file_mismatch', 'The stored file is not the one its message names', { cause });

async function put(transfer: Transfer, chatId: string, key: string, body: Uint8Array, url: string): Promise<void> {
    const send = transfer.fetch ?? fetch;
    let target = url;
    for (let attempt = 0; ; attempt += 1) {
        let failure: unknown;
        try {
            const res = await send(target, { method: 'PUT', body: body as Uint8Array<ArrayBuffer> });
            if (res.ok) return;
            // An address lives 15 minutes.
            if (res.status === 403) {
                const batch = await transfer.api.presignBatch(chatId, [{ key, byteSize: body.length }]);
                target = batch[key]!;
            }
            failure = new Error(`upload failed with status ${res.status}`);
        } catch (error) {
            failure = error;
        }
        if (attempt >= PUT_ATTEMPTS - 1) throw failure;
        await (transfer.sleep ?? sleep)(backoffMs(attempt));
    }
}

/** Encrypt and upload one file. The reference goes into a message, which has to be sent within 7 days. */
export async function uploadFile(transfer: Transfer, chatId: string, file: FileInput): Promise<AttachmentRef> {
    const size = file.data.length;
    const count = Math.max(1, Math.ceil(size / FILE_STREAM_CHUNK));
    const total = size + count * PART_OVERHEAD;
    if (total > (transfer.maxBytes ?? MAX_FILE_BYTES) || count > MAX_PARTS) throw tooLarge();

    const key = newFileKey();
    const encryptor = createFileEncryptor(key, `chat:${chatId}`);
    const parts = Array.from({ length: count }, (_, i) =>
        encryptor.push(file.data.subarray(i * FILE_STREAM_CHUNK, (i + 1) * FILE_STREAM_CHUNK), i === count - 1),
    );
    const { objectKey } = await transfer.api.presign(chatId, total);
    for (let at = 0; at < parts.length; at += URL_BATCH) {
        const batch = parts.slice(at, at + URL_BATCH);
        const keyed = batch.map((part, i) => ({ key: `${objectKey}.p${at + i}`, byteSize: part.length }));
        const urls = await transfer.api.presignBatch(chatId, keyed);
        for (const [i, part] of batch.entries()) {
            const name = keyed[i]!.key;
            await put(transfer, chatId, name, part, urls[name]!);
        }
    }
    return {
        objectKey,
        name: file.name,
        mime: file.mime,
        size,
        parts: count,
        hash: encryptor.hash(),
        key,
        stream: { v: 1, header: encryptor.header, chunkSize: FILE_STREAM_CHUNK },
    };
}

async function fetchObject(transfer: Transfer, objectKey: string, max: number): Promise<Uint8Array> {
    const url = await transfer.api.downloadUrl(objectKey);
    const res = await (transfer.fetch ?? fetch)(url);
    if (!res.ok) throw new Error(`download failed with status ${res.status}`);
    if (Number(res.headers.get('content-length') ?? 0) > max) throw tooLarge();
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > max) throw tooLarge();
    return bytes;
}

/** Where the message that names a file was posted: what its encryption is bound to. */
export interface FileOrigin {
    chatId: string;
    /** The key version of the message, for files sent before per-file keys. */
    keyVersion: number;
    roomKey: () => Promise<string | null>;
}

async function downloadStreamed(transfer: Transfer, ref: AttachmentRef, chatId: string): Promise<Uint8Array> {
    const { key, hash, parts = 0 } = ref;
    const { v, header, chunkSize } = ref.stream!;
    const limit = transfer.maxBytes ?? MAX_FILE_BYTES;
    // The sender wrote these numbers and they decide how much is fetched.
    const believable =
        v === 1 &&
        Number.isInteger(chunkSize) &&
        chunkSize >= 1 &&
        chunkSize <= FILE_STREAM_CHUNK &&
        Number.isInteger(parts) &&
        parts >= 1 &&
        parts <= Math.min(MAX_PARTS, Math.ceil(limit / chunkSize));
    if (!believable || !key || !hash) throw mismatch();

    const sealed: Uint8Array[] = [];
    for (let i = 0; i < parts; i += 1) {
        sealed.push(await fetchObject(transfer, `${ref.objectKey}.p${i}`, chunkSize + PART_OVERHEAD));
    }
    try {
        // Every part is checked against the message before any of them is decrypted.
        const check = createFileHashCheck(header, hash, parts, chunkSize);
        for (const part of sealed) check.push(part);
        check.final();
        const decryptor = createFileDecryptor(key, `chat:${chatId}`, header, hash, parts, chunkSize);
        const plain = sealed.map((part) => decryptor.push(part));
        decryptor.final();
        return Buffer.concat(plain);
    } catch (error) {
        throw mismatch(error);
    }
}

/** A file from before per-file keys: one blob under the room key, possibly stored in several objects. */
async function downloadBlob(transfer: Transfer, ref: AttachmentRef, from: FileOrigin): Promise<Uint8Array> {
    const limit = transfer.maxBytes ?? MAX_FILE_BYTES;
    const count = ref.parts ?? 1;
    if (!ref.hash || !Number.isInteger(count) || count < 1 || count > MAX_PARTS) throw mismatch();
    const roomKey = await from.roomKey();
    if (!roomKey) throw new HushgardBotError('key_unavailable', 'The key of this file is not sealed to the bot');
    const pieces: Uint8Array[] = [];
    let total = 0;
    for (let i = 0; i < count; i += 1) {
        const name = count > 1 ? `${ref.objectKey}.p${i}` : ref.objectKey;
        const piece = await fetchObject(transfer, name, limit);
        total += piece.length;
        if (total > limit) throw tooLarge();
        pieces.push(piece);
    }
    try {
        return decryptFile(Buffer.concat(pieces), roomKey, `chat:${from.chatId}#${from.keyVersion}`, ref.hash);
    } catch (error) {
        throw mismatch(error);
    }
}

/** Download, check and decrypt the file a message names. */
export function downloadFile(transfer: Transfer, ref: AttachmentRef, from: FileOrigin): Promise<Uint8Array> {
    // The object belongs to the chat its message is in; anything else is not this message's file.
    if (!ref.objectKey.startsWith(`${from.chatId}/`)) return Promise.reject(mismatch());
    return ref.stream ? downloadStreamed(transfer, ref, from.chatId) : downloadBlob(transfer, ref, from);
}
