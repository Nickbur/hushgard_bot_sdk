import { beforeAll, describe, expect, it } from 'vitest';
import { generateIdentity, initCrypto, publicIdentity, type PublicIdentity } from '@nickbur/hushgard-crypto';
import { MemoryStore, StateKeeper, newState } from './store.js';
import { KeyDirectory, pinOnFirstUse, type KeyChange, type KeyVerifier } from './trust.js';

beforeAll(initCrypto);

function directory(published: PublicIdentity[], verifier: KeyVerifier = pinOnFirstUse, listed: string[] = []) {
    const keeper = new StateKeeper(
        newState({ nodeUrl: 'https://n.test', botId: 'b', orgId: 'o', identity: generateIdentity('b') }),
        new MemoryStore(),
    );
    const asked: string[][] = [];
    const changes: KeyChange[] = [];
    const keys = new KeyDirectory({
        fetch: (ids) => {
            asked.push(ids);
            return Promise.resolve(published);
        },
        keeper,
        verifier,
        listed: new Set(listed),
        onKeyChange: (change) => changes.push(change),
    });
    return { keys, keeper, asked, changes };
}

const person = (id = 'u') => publicIdentity(generateIdentity(id));

describe('pinOnFirstUse', () => {
    it('trusts the first key and only that one', () => {
        const key = person();

        expect(pinOnFirstUse.accept(key, [])).toBe(true);
        expect(pinOnFirstUse.accept(key, [key.publicKeyId])).toBe(true);
        expect(pinOnFirstUse.accept(key, ['other'])).toBe(false);
    });
});

describe('KeyDirectory', () => {
    it('asks once for each key id and remembers the pin', async () => {
        const key = person();
        const { keys, keeper, asked } = directory([key]);

        await expect(keys.identity(key.publicKeyId)).resolves.toEqual(key);
        await expect(keys.identity(key.publicKeyId)).resolves.toEqual(key);

        expect(asked).toHaveLength(1);
        expect(keeper.state.pins.u).toEqual([key.publicKeyId]);
    });

    it('asks in batches of at most 50', async () => {
        const published = Array.from({ length: 51 }, (_, i) => person(`u${i}`));
        const { keys, asked } = directory(published);

        const found = await keys.lookup(published.map((p) => p.publicKeyId));

        expect(found.size).toBe(51);
        expect(asked.map((batch) => batch.length)).toEqual([50, 1]);
    });

    it('pins one key of a person seen first, also when a second comes with it', async () => {
        const real = person();
        const forged = person();
        const { keys, keeper, changes } = directory([real, forged]);

        const found = await keys.lookup([real.publicKeyId, forged.publicKeyId]);

        expect([...found.keys()]).toEqual([real.publicKeyId]);
        expect(keeper.state.pins.u).toEqual([real.publicKeyId]);
        expect(changes).toEqual([{ userId: 'u', publicKeyId: forged.publicKeyId, trusted: [real.publicKeyId] }]);
    });

    it('pins one key when two are first seen at the same moment', async () => {
        const first = person();
        const second = person();
        const { keys, keeper } = directory([first, second]);

        await Promise.all([keys.identity(first.publicKeyId), keys.identity(second.publicKeyId)]);

        expect(keeper.state.pins.u).toHaveLength(1);
    });

    it('takes further keys when a custom verifier says so', async () => {
        const older = person();
        const newer = person();
        const { keys } = directory([older, newer], { accept: () => true });

        await expect(keys.lookup([older.publicKeyId, newer.publicKeyId])).resolves.toHaveProperty('size', 2);
    });

    it('never asks a verifier about a person the operator listed', async () => {
        const listed = person();
        const other = person();
        const asked: string[] = [];
        const verifier = {
            accept: () => {
                asked.push('u');
                return true;
            },
        };
        const { keys, keeper } = directory([listed, other], verifier, ['u']);
        keeper.state.pins.u = [listed.publicKeyId];

        const found = await keys.lookup([listed.publicKeyId, other.publicKeyId]);

        expect([...found.keys()]).toEqual([listed.publicKeyId]);
        expect(asked).toEqual([]);
    });

    it('takes no key that is not what was asked for, or whose binding is broken', async () => {
        const key = person();
        const forged = { ...person(), userId: 'someone else' };
        const { keys } = directory([key, forged]);

        await expect(keys.identity(forged.publicKeyId)).resolves.toBeNull();
        await expect(keys.identity('not a key id')).resolves.toBeNull();
    });

    it('asks a custom verifier about new keys, and reports a refusal once', async () => {
        const key = person();
        const seen: string[] = [];
        const { keys, changes } = directory([key], {
            accept: (identity) => {
                seen.push(identity.publicKeyId);
                return Promise.resolve(false);
            },
        });

        await expect(keys.identity(key.publicKeyId)).resolves.toBeNull();
        await expect(keys.identity(key.publicKeyId)).resolves.toBeNull();

        expect(seen).toHaveLength(2);
        expect(changes).toEqual([{ userId: 'u', publicKeyId: key.publicKeyId, trusted: [] }]);
    });

    it('trusts a key by hand', async () => {
        const first = person();
        const second = person();
        const { keys, keeper } = directory([second]);
        keeper.state.pins.u = [first.publicKeyId];
        await expect(keys.identity(second.publicKeyId)).resolves.toBeNull();

        await keys.trust('u', second.publicKeyId);
        await keys.trust('u', second.publicKeyId);
        await keys.trust('new', 'k');

        await expect(keys.identity(second.publicKeyId)).resolves.toEqual(second);
        expect(keeper.state.pins.u).toEqual([first.publicKeyId, second.publicKeyId]);
        expect(keeper.state.pins.new).toEqual(['k']);
    });
});
