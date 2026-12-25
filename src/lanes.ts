/**
 * Work of different chats runs side by side and a chat's own in order. The saved position in the event stream
 * moves only past events that are all done, so whatever was not is read again after a restart.
 */

interface Open {
    cursor: number;
    done: boolean;
}

export class ChatLanes {
    private readonly tails = new Map<string, Promise<void>>();
    private readonly waiting = new Map<string, number>();
    /** In the order of the stream. A run of done ones is kept as its last, so a stuck head costs no memory. */
    private readonly open: Open[] = [];
    private readonly reached: (cursor: number) => Promise<void>;

    constructor(reached: (cursor: number) => Promise<void>) {
        this.reached = reached;
    }

    /** Places the saved position still waits on, together with the runs done behind them. */
    get size(): number {
        return this.open.length;
    }

    /** The chat's jobs that are not done. */
    backlog(chatId: string): number {
        return this.waiting.get(chatId) ?? 0;
    }

    /** Queue `job` behind the chat's earlier ones. It resolves false when it gave up, which keeps its place open. */
    add(chatId: string, cursor: number, job: () => Promise<boolean>): void {
        const entry = { cursor, done: false };
        this.open.push(entry);
        this.waiting.set(chatId, this.backlog(chatId) + 1);
        const tail = (this.tails.get(chatId) ?? Promise.resolve()).then(async () => {
            if (!(await job())) return;
            const left = this.backlog(chatId) - 1;
            if (left) {
                this.waiting.set(chatId, left);
            } else {
                this.waiting.delete(chatId);
                this.tails.delete(chatId);
            }
            await this.finish(entry);
        });
        this.tails.set(chatId, tail);
    }

    private async finish(entry: Open): Promise<void> {
        entry.done = true;
        let at = this.open.indexOf(entry);
        if (this.open[at - 1]?.done) this.open.splice(--at, 1);
        if (this.open[at + 1]?.done) this.open.splice(at, 1);
        if (this.open[0]!.done) await this.reached(this.open.shift()!.cursor);
    }
}
