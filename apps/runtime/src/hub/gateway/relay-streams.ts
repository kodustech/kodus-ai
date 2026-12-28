/**
 * How many streams one cell holds open on a relay of this hub replica. A relay admits a stream by what the cell holds
 * (a live claim), and one claim would otherwise admit any number of them: each is a socket to OpenBao, or an object
 * read from the store, on a hub every organization shares. `take` answers the release of the slot, or null at the cap.
 */
export class CellStreams {
    private readonly open = new Map<string, number>();

    constructor(readonly max: number) {}

    take(cellId: string): (() => void) | null {
        const n = this.open.get(cellId) ?? 0;
        if (n >= this.max) return null;
        this.open.set(cellId, n + 1);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const left = (this.open.get(cellId) ?? 1) - 1;
            if (left > 0) this.open.set(cellId, left);
            else this.open.delete(cellId);
        };
    }

    /** Streams the cell holds now. */
    of(cellId: string): number {
        return this.open.get(cellId) ?? 0;
    }
}
