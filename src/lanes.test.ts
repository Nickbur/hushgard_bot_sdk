import { describe, expect, it, vi } from 'vitest';
import { ChatLanes } from './lanes.js';

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A job that ends when the test says so. */
function held(): { job: () => Promise<boolean>; finish: () => void } {
    let finish = () => {};
    const done = new Promise<boolean>((resolve) => (finish = () => resolve(true)));
    return { job: () => done, finish };
}

const at_once = () => Promise.resolve(true);

describe('chat lanes', () => {
    it('moves the position only past what is done from the start', async () => {
        const reached: number[] = [];
        const lanes = new ChatLanes(async (cursor) => {
            reached.push(cursor);
        });
        const first = held();
        lanes.add('a', 1, first.job);
        lanes.add('b', 2, at_once);
        await settle();
        expect(reached).toEqual([]);

        first.finish();
        await vi.waitFor(() => expect(reached).toEqual([2]));
        expect(lanes.size).toBe(0);
        expect(lanes.backlog('a')).toBe(0);
    });

    it('keeps a long run done behind a stuck head as one place', async () => {
        const reached: number[] = [];
        const lanes = new ChatLanes(async (cursor) => {
            reached.push(cursor);
        });
        const stuck = held();
        const middle = held();
        lanes.add('a', 1, stuck.job);
        for (let cursor = 2; cursor < 50; cursor += 1) lanes.add('b', cursor, at_once);
        lanes.add('c', 50, middle.job);
        for (let cursor = 51; cursor < 100; cursor += 1) lanes.add('b', cursor, at_once);
        await settle();
        expect(lanes.size).toBe(4);
        middle.finish();
        await settle();
        expect(lanes.size).toBe(2);
        expect(lanes.backlog('a')).toBe(1);

        stuck.finish();
        await vi.waitFor(() => expect(reached).toEqual([99]));
    });

    it('keeps the place of a job that gave up', async () => {
        const reached = vi.fn(async () => {});
        const lanes = new ChatLanes(reached);
        // A job gives up only when the run is over, so the ones behind it do too.
        const gave_up = () => Promise.resolve(false);
        lanes.add('a', 1, gave_up);
        lanes.add('a', 2, gave_up);
        await settle();

        expect(reached).not.toHaveBeenCalled();
        expect(lanes.backlog('a')).toBe(2);
    });
});
