import type { FileTexts } from './import-graph/reach';

export const RUN_FILE_TEXTS_LIMITS = {
    /** Runs whose file texts are kept for their next round; the oldest is dropped past it. */
    runs: 8,
    /** File text kept per Run (base and head together); past it a read goes to the reader again, as before. */
    textBytes: 4 * 1024 * 1024,
    /** A Run ends at 45 min (RUN_TIMEOUT_MS); texts older than that belong to no live plan. */
    ttlMs: 45 * 60_000,
} as const;

/** One Run of one organization, at one base and head of one repository: the texts of one Run never answer another. */
export interface RunTextsScope {
    organizationId: string;
    runId: string;
    repositoryName: string;
    baseSha: string;
    headSha: string;
}

interface RunTexts {
    base: Map<string, string | null>;
    head: Map<string, string | null>;
    bytes: number;
    at: number;
}

const keyOf = (scope: RunTextsScope) => JSON.stringify([scope.organizationId, scope.runId, scope.repositoryName, scope.baseSha, scope.headSha]);

/**
 * The file texts each Run's planner rounds read, in memory, so a later round (or a later read of the same round) never
 * asks the Git platform again for a text the Run already has, and does not spend its read budget on it
 * (`import-graph/reach.ts` `FileTexts`). Only texts: the commit graph is the import graph's own process-wide cache.
 * Base and head are kept apart. Bounded by RUN_FILE_TEXTS_LIMITS; the caller drops a Run's texts after its last round
 * and when a round fails for good.
 */
export class RunFileTexts {
    private readonly runs = new Map<string, RunTexts>();

    constructor(private readonly now: () => number = Date.now) {}

    /** The Run's texts at its base and head, as the import graph reads them. */
    textsFor(scope: RunTextsScope): { base: FileTexts; head: FileTexts } {
        const key = keyOf(scope);
        const now = this.now();
        let found = this.runs.get(key);
        if (found && now - found.at > RUN_FILE_TEXTS_LIMITS.ttlMs) found = undefined;
        const run: RunTexts = found ?? { base: new Map(), head: new Map(), bytes: 0, at: now };
        this.runs.delete(key);
        this.runs.set(key, run);
        for (const [k, v] of this.runs) if (now - v.at > RUN_FILE_TEXTS_LIMITS.ttlMs) this.runs.delete(k);
        while (this.runs.size > RUN_FILE_TEXTS_LIMITS.runs) this.runs.delete(this.runs.keys().next().value as string);
        const side = (texts: Map<string, string | null>): FileTexts => ({
            get: (path) => texts.get(path),
            keep: (path, text) => {
                if (texts.has(path)) return;
                const size = (text?.length ?? 0) + path.length;
                if (run.bytes + size > RUN_FILE_TEXTS_LIMITS.textBytes) return;
                texts.set(path, text);
                run.bytes += size;
            },
        });
        return { base: side(run.base), head: side(run.head) };
    }

    /** Drops the texts of one Run of one organization (its plan is done, or failed for good). */
    dropRun(organizationId: string, runId: string): void {
        for (const k of this.runs.keys()) {
            const [org, id] = JSON.parse(k) as string[];
            if (org === organizationId && id === runId) this.runs.delete(k);
        }
    }

    /** Runs whose texts are kept. */
    get size(): number {
        return this.runs.size;
    }
}
