/**
 * The "Specialist Agents" entry of the PR timeline: heavy mode's lenses as one
 * row, the list of lenses in its metadata. One row per review: a chunked
 * review runs the lenses once per batch, and every batch lands on the same row,
 * each lens keyed by lens and batch. Writes go one after another, so an update
 * never reads a row the previous one has not written yet.
 */
import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import type {
    AgentProgressEvent,
    SpecialistAgentEntry,
} from '@libs/code-review/infrastructure/agents/review-agent.contract';

export const SPECIALISTS_STAGE_NAME = 'AgentReview::specialists';

export interface SpecialistsRowWriter {
    /** Creates the row in progress; resolves its id, or undefined. */
    create(
        label: string,
        metadata: Record<string, unknown>,
    ): Promise<string | undefined>;
    update(
        uuid: string,
        data: {
            status: AutomationStatus;
            message: string;
            metadata: Record<string, unknown>;
            finishedAt?: Date;
        },
    ): Promise<boolean | void>;
}

export interface SpecialistsRow {
    status: AutomationStatus;
    label: string;
    specialists: SpecialistAgentEntry[];
}

const batchOf = (e: SpecialistAgentEntry) => e.batchIndex ?? 1;

/**
 * The row for the lenses as they stand. `stoppedBatches` are the batches whose
 * generalist failed, which stops that batch's lenses: their entries stay
 * listed as stopped but leave the count, and the row reads stopped only when
 * no batch is left. When `expectedBatches > 1` and fewer than `expectedBatches`
 * batches have settled, the row stays IN_PROGRESS so monotonic persistence does
 * not lock the shared row before later batches start.
 */
export function summarizeSpecialists(
    entries: SpecialistAgentEntry[],
    stoppedBatches: ReadonlySet<number> = new Set(),
    expectedBatches = 1,
): SpecialistsRow {
    const title = 'Specialist Agents';
    const live = entries.filter((e) => !stoppedBatches.has(batchOf(e)));
    // A stopped batch's lenses stay listed, as stopped, out of the counts.
    const listed = entries.map((e) =>
        stoppedBatches.has(batchOf(e)) && e.status === 'running'
            ? { ...e, status: 'stopped' as const }
            : e,
    );
    const lenses = new Map<string, SpecialistAgentEntry[]>();
    for (const e of live) {
        lenses.set(e.label, [...(lenses.get(e.label) ?? []), e]);
    }
    const total = lenses.size;

    const batchStatuses = new Map<number, SpecialistAgentEntry[]>();
    for (const e of entries) {
        const b = batchOf(e);
        batchStatuses.set(b, [...(batchStatuses.get(b) ?? []), e]);
    }
    const settledBatches = new Set<number>(stoppedBatches);
    for (const [b, batchEntries] of batchStatuses) {
        if (
            batchEntries.length > 0 &&
            batchEntries.every((e) => e.status !== 'running')
        ) {
            settledBatches.add(b);
        }
    }
    const hasRemainingBatches =
        expectedBatches > 1 && settledBatches.size < expectedBatches;

    if (live.some((e) => e.status === 'running')) {
        return {
            status: AutomationStatus.IN_PROGRESS,
            label: `${title} — running ${total} agents`,
            specialists: listed,
        };
    }

    const findings = live.reduce((sum, e) => sum + (e.kept ?? 0), 0);
    const stopped = stoppedBatches.size;
    const stoppedText =
        stopped > 0
            ? ` · ${stopped} ${stopped === 1 ? 'batch' : 'batches'} stopped because the Generalist Agent failed`
            : '';

    if (hasRemainingBatches) {
        const progressLabel =
            total === 0
                ? `${title} — ${settledBatches.size}/${expectedBatches} batches complete${stoppedText}`
                : `${title} — ${settledBatches.size}/${expectedBatches} batches complete · ${findings} ${findings === 1 ? 'finding' : 'findings'}${stoppedText}`;
        return {
            status: AutomationStatus.IN_PROGRESS,
            label: progressLabel,
            specialists: listed,
        };
    }

    if (stoppedBatches.size > 0 && total === 0) {
        return {
            status: AutomationStatus.SKIPPED,
            label: `${title} — stopped because the Generalist Agent failed`,
            specialists: listed,
        };
    }
    if (total === 0) {
        return {
            status: AutomationStatus.SKIPPED,
            label: `${title} — no agent reported`,
            specialists: listed,
        };
    }

    const ran = [...lenses.values()].filter((list) =>
        list.every((e) => e.status === 'success'),
    ).length;
    // A stopped batch's files went without lenses: never a full success.
    const status =
        ran === total && stoppedBatches.size === 0
            ? AutomationStatus.SUCCESS
            : ran === 0
              ? AutomationStatus.ERROR
              : AutomationStatus.PARTIAL_ERROR;
    const ranText = ran === total ? `${total} ran` : `${ran} of ${total} ran`;
    return {
        status,
        label: `${title} — ${ranText} · ${findings} ${findings === 1 ? 'finding' : 'findings'}${stoppedText}`,
        specialists: listed,
    };
}

export class SpecialistsTimeline {
    private rowId?: string;
    private lastStatus?: AutomationStatus;
    private lastLabel = 'Specialist Agents';
    private lastSpecialists: SpecialistAgentEntry[] = [];
    private pendingTerminal?: SpecialistsRow;
    private expectedBatches = 1;
    private closed = false;
    private readonly entries = new Map<string, SpecialistAgentEntry>();
    private readonly stoppedBatches = new Set<number>();
    private chain: Promise<void> = Promise.resolve();

    constructor(private readonly writer: SpecialistsRowWriter) {}

    /** Queues the event's write behind the previous one. */
    record(event: AgentProgressEvent): Promise<void> {
        if (this.closed) {
            return this.chain;
        }
        this.chain = this.chain
            .then(() => this.write(event))
            .catch(() => undefined);
        return this.chain;
    }

    /** Finalizes an in-progress specialist row when the stage exits early. */
    closePending(status: AutomationStatus, reason: string): Promise<void> {
        if (this.closed) {
            return this.chain;
        }
        this.closed = true;
        this.chain = this.chain
            .then(() => this.applyClosePending(status, reason))
            .catch(() => undefined);
        return this.chain;
    }

    /** Waits for all queued writes to settle. */
    flush(): Promise<void> {
        return this.chain;
    }

    private async write(event: AgentProgressEvent): Promise<void> {
        if (event.batchTotal && event.batchTotal > this.expectedBatches) {
            this.expectedBatches = event.batchTotal;
        }
        for (const e of event.specialists ?? []) {
            const batchIndex = e.batchIndex ?? event.batchIndex ?? 1;
            const entry =
                e.batchIndex === undefined && event.batchIndex !== undefined
                    ? { ...e, batchIndex }
                    : e;
            this.entries.set(`${e.label}#${batchIndex}`, entry);
        }
        if (event.specialistsStoppedByGeneralist) {
            this.stoppedBatches.add(event.batchIndex ?? 1);
        }
        const row = summarizeSpecialists(
            [...this.entries.values()],
            this.stoppedBatches,
            this.expectedBatches,
        );
        const metadata = {
            visibility: 'secondary',
            label: row.label,
            specialists: row.specialists,
        };

        if (!this.rowId) {
            this.rowId = await this.writer.create(row.label, metadata);
            if (!this.rowId) {
                return;
            }
            this.lastStatus = AutomationStatus.IN_PROGRESS;
            this.lastLabel = row.label;
            this.lastSpecialists = row.specialists;
            if (row.status === AutomationStatus.IN_PROGRESS) {
                return;
            }
        }
        const updated = await this.writer.update(this.rowId, {
            status: row.status,
            message: row.label,
            metadata,
            ...(row.status !== AutomationStatus.IN_PROGRESS && {
                finishedAt: new Date(),
            }),
        });
        if (updated === false) {
            if (row.status !== AutomationStatus.IN_PROGRESS) {
                this.pendingTerminal = row;
            }
            return;
        }
        this.lastStatus = row.status;
        this.lastLabel = row.label;
        this.lastSpecialists = row.specialists;
        this.pendingTerminal = undefined;
    }

    private async applyClosePending(
        status: AutomationStatus,
        reason: string,
    ): Promise<void> {
        if (
            !this.rowId ||
            this.lastStatus !== AutomationStatus.IN_PROGRESS
        ) {
            return;
        }
        if (this.pendingTerminal) {
            try {
                const retried = await this.writer.update(this.rowId, {
                    status: this.pendingTerminal.status,
                    message: this.pendingTerminal.label,
                    metadata: {
                        visibility: 'secondary',
                        label: this.pendingTerminal.label,
                        specialists: this.pendingTerminal.specialists,
                    },
                    finishedAt: new Date(),
                });
                if (retried !== false) {
                    this.lastStatus = this.pendingTerminal.status;
                    this.lastLabel = this.pendingTerminal.label;
                    this.lastSpecialists = this.pendingTerminal.specialists;
                    this.pendingTerminal = undefined;
                    return;
                }
            } catch {
                // Fall through to settled/fallback cleanup below.
            }
        }
        const entries = [...this.entries.values()];
        const hasRunningLive = entries.some(
            (entry) =>
                !this.stoppedBatches.has(batchOf(entry)) &&
                entry.status === 'running',
        );

        // If every recorded lens already finished (e.g. a later batch had no
        // lens work), finalize from the settled summary unless the pass was
        // abandoned or errored before the remaining batches ran.
        if (
            !hasRunningLive &&
            (entries.length > 0 || this.stoppedBatches.size > 0)
        ) {
            const settled = summarizeSpecialists(
                entries,
                this.stoppedBatches,
                1,
            );
            const settledBatchIds = new Set<number>(this.stoppedBatches);
            for (const entry of entries) {
                settledBatchIds.add(batchOf(entry));
            }
            const hasUnsettledBatches =
                settledBatchIds.size < this.expectedBatches;
            const abandonedMidReview =
                hasUnsettledBatches && status === AutomationStatus.SKIPPED;
            const failedBeforeRemainingBatches =
                hasUnsettledBatches &&
                status === AutomationStatus.ERROR &&
                reason !== 'Agent finished without a terminal status';

            let finalStatus = settled.status;
            let finalLabel = settled.label;
            if (abandonedMidReview) {
                finalStatus = status;
                finalLabel = `${settled.label} (${reason})`;
            } else if (failedBeforeRemainingBatches) {
                finalStatus =
                    settled.status === AutomationStatus.SUCCESS
                        ? AutomationStatus.PARTIAL_ERROR
                        : settled.status;
                finalLabel = `${settled.label} (${reason})`;
            }
            const updated = await this.writer.update(this.rowId, {
                status: finalStatus,
                message: finalLabel,
                metadata: {
                    visibility: 'secondary',
                    label: finalLabel,
                    specialists: settled.specialists,
                },
                finishedAt: new Date(),
            });
            if (updated === false) {
                return;
            }
            this.lastStatus = finalStatus;
            this.lastLabel = finalLabel;
            this.lastSpecialists = settled.specialists;
            return;
        }

        const label = `${this.lastLabel} (${reason})`;
        const finalizedSpecialists = this.lastSpecialists.map((entry) =>
            entry.status === 'running'
                ? { ...entry, status: 'stopped' as const }
                : entry,
        );
        const updated = await this.writer.update(this.rowId, {
            status,
            message: label,
            metadata: {
                visibility: 'secondary',
                label,
                specialists: finalizedSpecialists,
            },
            finishedAt: new Date(),
        });
        if (updated === false) {
            return;
        }
        this.lastStatus = status;
        this.lastLabel = label;
        this.lastSpecialists = finalizedSpecialists;
    }
}
