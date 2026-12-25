import { beforeEach, describe, expect, it } from 'vitest';
import { FILE_STREAM_CHUNK, encryptFile, generateRoomKey, initCrypto } from '@nickbur/hushgard-crypto';
import { BotApi } from './api.js';
import { downloadFile, uploadFile, type FileOrigin, type Transfer } from './files.js';
import { FakeNode, NODE_URL, failure } from './testing/fakeNode.js';
import type { AttachmentRef } from './types.js';

let node: FakeNode;
let transfer: Transfer;
let chatId: string;
let from: FileOrigin;
const roomKey = { value: null as string | null };

beforeEach(async () => {
    await initCrypto();
    node = await FakeNode.create();
    chatId = 'chat-1';
    roomKey.value = null;
    transfer = {
        api: new BotApi({ baseUrl: `${NODE_URL}/v1/bot`, token: () => node.botToken, fetch: node.fetch }),
        fetch: node.fetch,
        sleep: () => Promise.resolve(),
    };
    from = { chatId, keyVersion: 1, roomKey: () => Promise.resolve(roomKey.value) };
});

const bytes = (length: number) => Uint8Array.from({ length }, (_, i) => i % 251);

describe('streamed files', () => {
    it('round trips a file of several parts', async () => {
        const data = bytes(FILE_STREAM_CHUNK + 5);

        const ref = await uploadFile(transfer, chatId, { name: 'big.bin', mime: 'application/zip', data });

        expect(ref).toMatchObject({ size: data.length, parts: 2, name: 'big.bin' });
        expect(Buffer.from(await downloadFile(transfer, ref, from)).equals(Buffer.from(data))).toBe(true);
    });

    it('round trips an empty file', async () => {
        const ref = await uploadFile(transfer, chatId, { name: 'empty', mime: 'text/plain', data: new Uint8Array() });

        await expect(downloadFile(transfer, ref, from)).resolves.toHaveLength(0);
    });

    it('hands out nothing when a stored part was changed', async () => {
        const ref = await uploadFile(transfer, chatId, { name: 'n', mime: 'm', data: bytes(100) });
        const part = node.objects.get(`${ref.objectKey}.p0`)!;
        part[3] = part[3]! ^ 1;

        await expect(downloadFile(transfer, ref, from)).rejects.toMatchObject({ code: 'file_mismatch' });
    });

    it.each<[string, Partial<AttachmentRef>]>([
        ['too many parts', { parts: 1000 }],
        ['no key', { key: undefined }],
        ['no hash', { hash: undefined }],
        ['another format', { stream: { v: 2 as 1, header: '', chunkSize: 1 } }],
        ['a chunk size over the format', { stream: { v: 1, header: '', chunkSize: FILE_STREAM_CHUNK * 2 } }],
    ])('refuses a reference with %s', async (_name, change) => {
        const ref = await uploadFile(transfer, chatId, { name: 'n', mime: 'm', data: bytes(10) });

        await expect(downloadFile(transfer, { ...ref, ...change }, from)).rejects.toMatchObject({
            code: 'file_mismatch',
        });
    });

    it('refuses a file of another chat', async () => {
        const ref = await uploadFile(transfer, 'chat-2', { name: 'n', mime: 'm', data: bytes(10) });

        await expect(downloadFile(transfer, ref, from)).rejects.toMatchObject({ code: 'file_mismatch' });
    });

    it('holds the size limit both ways', async () => {
        const small = { ...transfer, maxBytes: 100 };
        await expect(uploadFile(small, chatId, { name: 'n', mime: 'm', data: bytes(100) })).rejects.toMatchObject({
            code: 'file_too_large',
        });

        const ref = await uploadFile(transfer, chatId, { name: 'n', mime: 'm', data: bytes(10) });
        node.objects.set(`${ref.objectKey}.p0`, bytes(5_000_000));
        await expect(downloadFile(transfer, ref, from)).rejects.toMatchObject({ code: 'file_too_large' });
    });

    it('signs a new address when the old one has run out, and tries a failed upload again', async () => {
        const puts: string[] = [];
        const flaky: Transfer = {
            ...transfer,
            fetch: (input, init) => {
                if (init?.method === 'PUT') {
                    puts.push(input as string);
                    if (puts.length === 1) return Promise.resolve(new Response(null, { status: 403 }));
                    if (puts.length === 2) return Promise.reject(new TypeError('fetch failed'));
                }
                return node.fetch(input, init);
            },
        };

        const ref = await uploadFile(flaky, chatId, { name: 'n', mime: 'm', data: bytes(10) });

        expect(puts).toHaveLength(3);
        expect(node.objects.has(`${ref.objectKey}.p0`)).toBe(true);
        expect(node.requests.filter((r) => r.path === '/uploads/presign-batch')).toHaveLength(2);
    });

    it('gives up an upload after three tries', async () => {
        const broken: Transfer = {
            ...transfer,
            fetch: (input, init) =>
                init?.method === 'PUT' ? Promise.resolve(new Response(null, { status: 500 })) : node.fetch(input, init),
        };

        await expect(uploadFile(broken, chatId, { name: 'n', mime: 'm', data: bytes(1) })).rejects.toThrow('500');
    });

    it('reports a part the storage does not have', async () => {
        const ref = await uploadFile(transfer, chatId, { name: 'n', mime: 'm', data: bytes(1) });
        node.objects.clear();

        await expect(downloadFile(transfer, ref, from)).rejects.toThrow('404');
        node.scripted.push(() => failure(404, 'attachment_not_found'));
        await expect(downloadFile(transfer, ref, from)).rejects.toMatchObject({ code: 'attachment_not_found' });
    });
});

describe('files from before per-file keys', () => {
    function legacy(data: Uint8Array, parts: number): AttachmentRef {
        const key = generateRoomKey();
        roomKey.value = key;
        const { blob, hash } = encryptFile(data, key, `chat:${chatId}#1`);
        const objectKey = `${chatId}/u/o`;
        if (parts === 1) node.objects.set(objectKey, blob);
        else {
            node.objects.set(`${objectKey}.p0`, blob.subarray(0, 10));
            node.objects.set(`${objectKey}.p1`, blob.subarray(10));
        }
        return { objectKey, name: 'old', mime: 'm', size: data.length, hash, ...(parts > 1 ? { parts } : {}) };
    }

    it.each([1, 2])('reads one stored as %i object(s)', async (parts) => {
        const ref = legacy(bytes(40), parts);

        await expect(downloadFile(transfer, ref, from)).resolves.toEqual(bytes(40));
    });

    it('refuses one without a hash, without its key, or changed', async () => {
        const ref = legacy(bytes(40), 1);
        await expect(downloadFile(transfer, { ...ref, hash: undefined }, from)).rejects.toMatchObject({
            code: 'file_mismatch',
        });
        await expect(downloadFile(transfer, { ...ref, hash: '00'.repeat(32) }, from)).rejects.toMatchObject({
            code: 'file_mismatch',
        });
        roomKey.value = null;
        await expect(downloadFile(transfer, ref, from)).rejects.toMatchObject({ code: 'key_unavailable' });
    });

    it('holds the limit over all objects together', async () => {
        const ref = legacy(bytes(40), 2);

        await expect(downloadFile({ ...transfer, maxBytes: 60 }, ref, from)).rejects.toMatchObject({
            code: 'file_too_large',
        });
    });
});
