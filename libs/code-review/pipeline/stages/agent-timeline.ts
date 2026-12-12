/**
 * Serialized, monotonic tracker for per-agent PR timeline rows.
 *
 * Each (agent, replica, batch) maps to one deterministic stageName key and one
 * database row. Writes run sequentially on a single promise chain so updates
 * never race ahead of creates, terminal states (SUCCESS/ERROR) never regress
 * back to IN_PROGRESS, and `closePending` + `flush` guarantee no row stays
 * IN_PROGRESS after the stage exits.
 */
import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import type { AgentProgressEvent } from '@libs/code-review/infrastructure/agents/review-agent.contract';

const CUSTOM_AGENT_RUN_PREFIX = 'kodus-custom-agent-';
const BATCH_SUFFIX_RE = /\s+batch\s+\d+\/\d+$/i;

const TERMINAL_STATUSES: ReadonlySet<AutomationStatus> = new Set([
    AutomationStatus.SUCCESS,
    AutomationStatus.ERROR,
    AutomationStatus.PARTIAL_ERROR,
    AutomationStatus.SKIPPED,
]);

export function isTerminalAutomationStatus(
    status: AutomationStatus | undefined,
): boolean {
    return status !== undefined && TERMINAL_STATUSES.has(status);
}

export interface AgentTimelineRowData {
    status: AutomationStatus;
    message: string;
    metadata: Record<string, unknown>;
    finishedAt?: Date;
}

export type AgentTimelineCreateResult =
    | string
    | { rowId?: string; status?: AutomationStatus }
    | undefined;

export interface AgentTimelineRowWriter {
    /** Creates the row and resolves its uuid (or { rowId, status }), or undefined if unavailable. */
    create(
        stageName: string,
        data: AgentTimelineRowData,
    ): Promise<AgentTimelineCreateResult>;
    update(uuid: string, data: AgentTimelineRowData): Promise<boolean | void>;
}

export interface AgentTimelineTag {
    key: string;
    label: string;
}

export interface AgentTimelineOptions {
    customAgentNames?: ReadonlyMap<string, string>;
    tag?: AgentTimelineTag;
}

interface TrackedRow {
    rowId?: string;
    status: AutomationStatus;
    label: string;
    metadata: Record<string, unknown>;
    toolCalls: Array<{ tool: string; args: string }>;
    pendingTerminal?: AgentTimelineRowData;
}

export function customAgentSlugOf(
    event: Pick<AgentProgressEvent, 'agentName'>,
): string | undefined {
    if (!event.agentName?.startsWith(CUSTOM_AGENT_RUN_PREFIX)) {
        return undefined;
    }
    const slug = event.agentName
        .slice(CUSTOM_AGENT_RUN_PREFIX.length)
        .replace(BATCH_SUFFIX_RE, '')
        .trim();
    return slug || undefined;
}

export function getAgentStageName(event: AgentProgressEvent): string {
    const customSlug = customAgentSlugOf(event);
    const baseName = customSlug
        ? `custom-agent-${customSlug}`
        : event.agentCategory ||
          event.agentName
              .replace(BATCH_SUFFIX_RE, '')
              .replace('kodus-', '')
              .replace('-review-agent', '');

    const replicaPart =
        event.agentReplicaTotal &&
        event.agentReplicaTotal > 1 &&
        event.agentReplicaIndex
            ? `-r${event.agentReplicaIndex}`
            : '';

    const batchPart =
        event.batchTotal && event.batchTotal > 1 && event.batchIndex
            ? ` batch ${event.batchIndex}/${event.batchTotal}`
            : '';

    return `AgentReview::${baseName}${replicaPart}${batchPart}`;
}

export function formatAgentLabel(
    event: AgentProgressEvent,
    customAgentNames?: ReadonlyMap<string, string>,
): string {
    const name =
        event.agentCategory ||
        event.agentName
            .replace(BATCH_SUFFIX_RE, '')
            .replace('kodus-', '')
            .replace('-review-agent', '');
    const customSlug = customAgentSlugOf(event);
    const icon =
        name === 'bug'
            ? 'Bug'
            : name === 'security'
              ? 'Security'
              : name === 'generalist'
                ? 'Generalist'
                : name === 'rules' || name === 'kody_rules'
                  ? 'Rules'
                  : 'Performance';
    const title = customSlug
        ? customAgentNames?.get(customSlug) || customSlug
        : `${icon} Agent`;
    const replicaSuffix =
        event.agentReplicaTotal &&
        event.agentReplicaTotal > 1 &&
        event.agentReplicaIndex
            ? ` #${event.agentReplicaIndex}/${event.agentReplicaTotal}`
            : '';
    const duration = event.durationMs
        ? `in ${Math.round(event.durationMs / 1000)}s`
        : '';
    const batchSuffix =
        event.batchTotal && event.batchTotal > 1 && event.batchIndex
            ? ` — batch ${event.batchIndex}/${event.batchTotal}`
            : '';

    switch (event.status) {
        case 'started':
            return `${title}${replicaSuffix}${batchSuffix} — investigating...`;
        case 'batch_started':
            return `${title}${replicaSuffix}${batchSuffix} — starting (${event.batchFiles ?? 0} files)`;
        case 'batch_completed':
            return `${title}${replicaSuffix}${batchSuffix} — ${event.findings ?? 0} findings ${duration}`;
        case 'investigating':
            return `${title}${replicaSuffix}${batchSuffix} — step ${event.step}, ${event.toolCalls?.length ?? 0} tool calls`;
        case 'completed': {
            const suffix =
                event.source === 'second-chance'
                    ? ' (recovered via second-chance)'
                    : event.source === 'generate-object'
                      ? ' (structured by fallback)'
                      : '';
            return `${title}${replicaSuffix}${batchSuffix} — ${event.findings ?? 0} findings ${duration}${suffix}`;
        }
        case 'error': {
            if (event.finishReason === 'timeout') {
                return `${title}${replicaSuffix}${batchSuffix} — timed out after ${duration} (${event.step ?? 0} steps)`;
            }
            if (event.finishReason === 'max-steps') {
                return `${title}${replicaSuffix}${batchSuffix} — hit step limit (${event.step ?? 0} steps, no findings)`;
            }
            if (event.finishReason === 'no-result') {
                return `${title}${replicaSuffix}${batchSuffix} — stopped without submitting a result (${event.step ?? 0} steps)`;
            }
            const reason =
                event.errorFriendlyMessage ||
                (event.errorMessage
                    ? `${event.errorName ? `${event.errorName}: ` : ''}${event.errorMessage.substring(0, 180)}${event.errorMessage.length > 180 ? '…' : ''}`
                    : '');
            const errSummary = reason ? ` — ${reason}` : '';
            return `${title}${replicaSuffix}${batchSuffix} — failed ${duration}${errSummary}`;
        }
        default:
            return `${title}${replicaSuffix}`;
    }
}

function mapEventStatus(
    status: AgentProgressEvent['status'],
): AutomationStatus {
    switch (status) {
        case 'completed':
        case 'batch_completed':
            return AutomationStatus.SUCCESS;
        case 'error':
            return AutomationStatus.ERROR;
        default:
            return AutomationStatus.IN_PROGRESS;
    }
}

function summarizeToolCalls(
    calls: Array<{ tool: string; args: string }>,
): Record<string, number> {
    const summary: Record<string, number> = {};
    for (const c of calls) {
        summary[c.tool] = (summary[c.tool] || 0) + 1;
    }
    return summary;
}

export class AgentTimelineTracker {
    private readonly rows = new Map<string, TrackedRow>();
    private readonly chains = new Map<string, Promise<void>>();
    private closePromise?: Promise<void>;
    private closed = false;

    constructor(
        private readonly writer: AgentTimelineRowWriter,
        private readonly options: AgentTimelineOptions = {},
    ) {}

    /** Queues an event write behind prior writes for the same stage row. No-op after closePending. */
    record(event: AgentProgressEvent): Promise<void> {
        if (this.closed) {
            return this.flush();
        }
        const stageName = this.stageNameOf(event);
        const prev = this.chains.get(stageName) ?? Promise.resolve();
        const next = prev
            .then(() => this.applyEvent(event))
            .catch(() => undefined);
        this.chains.set(stageName, next);
        return next;
    }

    /**
     * Finalizes every tracked non-terminal row that has a persisted rowId and
     * prevents any further late events from writing.
     */
    closePending(status: AutomationStatus, reason: string): Promise<void> {
        if (this.closed) {
            return this.flush();
        }
        this.closed = true;
        const pendingChains = Array.from(this.chains.values());
        this.closePromise = Promise.all(pendingChains)
            .then(() => this.applyClosePending(status, reason))
            .catch(() => undefined);
        return this.closePromise;
    }

    /** Waits for all queued per-row writes (including closePending) to settle. */
    async flush(): Promise<void> {
        await Promise.all([
            ...this.chains.values(),
            ...(this.closePromise ? [this.closePromise] : []),
        ]);
    }

    private stageNameOf(event: AgentProgressEvent): string {
        const base = getAgentStageName(event);
        return this.options.tag ? `${base}::${this.options.tag.key}` : base;
    }

    private labelOf(event: AgentProgressEvent): string {
        const base = formatAgentLabel(event, this.options.customAgentNames);
        return this.options.tag
            ? `${base} · ${this.options.tag.label}`
            : base;
    }

    private async applyEvent(event: AgentProgressEvent): Promise<void> {
        const stageName = this.stageNameOf(event);
        const existing = this.rows.get(stageName);

        // Monotonic terminal state: once a row reaches SUCCESS/ERROR/etc.,
        // ignore all subsequent events so it never regresses or duplicates.
        if (existing && isTerminalAutomationStatus(existing.status)) {
            return;
        }

        const nextStatus = mapEventStatus(event.status);
        const isTerminal = isTerminalAutomationStatus(nextStatus);
        // Once a terminal payload is waiting for retry, ignore late
        // non-terminal events so they cannot overwrite or clear pendingTerminal.
        if (existing?.pendingTerminal && !isTerminal) {
            return;
        }
        const label = this.labelOf(event);

        const toolCalls = existing ? existing.toolCalls : [];
        if (event.toolCalls?.length) {
            toolCalls.push(...event.toolCalls);
        }

        const metadata: Record<string, unknown> = {
            ...(existing?.metadata ?? {}),
            visibility: 'secondary',
            label,
        };

        if (isTerminal) {
            metadata.agentTrace = {
                category: event.agentCategory,
                replicaIndex: event.agentReplicaIndex,
                replicaTotal: event.agentReplicaTotal,
                steps: event.step,
                findings: event.findings,
                durationMs: event.durationMs,
                totalTokens: event.totalTokens,
                toolCalls: toolCalls.slice(-30),
                toolSummary: summarizeToolCalls(toolCalls),
                suggestionsPreview: event.suggestionsPreview,
                coverage: event.coverage,
                verification: event.verification,
                anomalies: event.anomalies,
                ...(event.status === 'error' && {
                    error: {
                        name: event.errorName,
                        message: event.errorMessage,
                        finishReason: event.finishReason,
                    },
                }),
            };
        }

        const payload: AgentTimelineRowData = {
            status: nextStatus,
            message: label,
            metadata,
            ...(isTerminal && { finishedAt: new Date() }),
        };

        if (!existing?.rowId) {
            const created = await this.writer.create(stageName, payload);
            const rowId =
                typeof created === 'string' ? created : created?.rowId;
            const persistedStatus =
                typeof created === 'object' && created?.status
                    ? created.status
                    : nextStatus;
            const pendingTerminal =
                isTerminal && !isTerminalAutomationStatus(persistedStatus)
                    ? payload
                    : undefined;
            this.rows.set(stageName, {
                rowId,
                status: persistedStatus,
                label,
                metadata,
                toolCalls,
                pendingTerminal,
            });
            return;
        }

        const updated = await this.writer.update(existing.rowId, payload);
        if (updated === false) {
            if (isTerminal) {
                existing.pendingTerminal = payload;
            }
            return;
        }
        existing.status = nextStatus;
        existing.label = label;
        existing.metadata = metadata;
        existing.pendingTerminal = undefined;
    }

    private async applyClosePending(
        status: AutomationStatus,
        reason: string,
    ): Promise<void> {
        for (const entry of this.rows.values()) {
            if (isTerminalAutomationStatus(entry.status)) {
                continue;
            }
            if (!entry.rowId) {
                entry.status = status;
                continue;
            }
            if (entry.pendingTerminal) {
                try {
                    const retried = await this.writer.update(
                        entry.rowId,
                        entry.pendingTerminal,
                    );
                    if (retried !== false) {
                        entry.status = entry.pendingTerminal.status;
                        entry.label = entry.pendingTerminal.message;
                        entry.metadata = entry.pendingTerminal.metadata;
                        entry.pendingTerminal = undefined;
                        continue;
                    }
                } catch {
                    // Fall through to fallback cleanup below.
                }
            }
            const message = entry.label ? `${entry.label} (${reason})` : reason;
            const metadata: Record<string, unknown> = {
                ...entry.metadata,
                visibility: 'secondary',
                label: message,
            };
            try {
                const updated = await this.writer.update(entry.rowId, {
                    status,
                    message,
                    metadata,
                    finishedAt: new Date(),
                });
                if (updated === false) {
                    continue;
                }
                entry.status = status;
                entry.label = message;
                entry.metadata = metadata;
                entry.pendingTerminal = undefined;
            } catch {
                // Best effort — continue closing remaining tracked rows.
            }
        }
    }
}
