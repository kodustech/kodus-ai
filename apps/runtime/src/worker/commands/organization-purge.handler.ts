import { Logger } from '@nestjs/common';

import { RuntimeCommandName, RuntimeOrganizationPurgeRequestedSchema } from '@libs/runtime/contracts/runtime-commands';
import type { RunProjectionStore } from '@libs/runtime/run';

import type { EvidenceStore } from '../../shared/evidence/file-evidence-store';
import type { OrganizationPurgeStore } from '../../shared/persistence/organization-purge';
import type { CellDataPurger, ClaimReleaser, RunStreamPurger } from '../run/ports';
import type { CommandHandler } from './command-handlers';
import type { RunEngine } from './run-engine.port';

/** The organization still has a live Run or a claim that was not released, or a cell that has not removed its data yet: the broker retries the command with a delay. */
export class OrganizationPurgeNotReadyError extends Error {
    constructor(
        readonly liveRuns: number,
        readonly liveClaims: number,
        readonly cellsPending: number = 0,
    ) {
        super(`organization purge waits for ${liveRuns} live Runs, ${liveClaims} live claims and ${cellsPending} cells`);
    }
}

/**
 * Every Runtime datum of one organization (docs/runtime/architecture.md "Data lifecycle"): it cancels the live Runs,
 * releases the live claims through the hub, and only when no Run or claim is live deletes the evidence under
 * `{orgId}/`, the staged source tarballs under `sources/{orgId}/` and every row of the organization.
 *
 * - A Run is stopped with `engine.stop`, which starts its finalization and returns; the handler never waits on it.
 *   The finalization (and the hub's release) ends the claims within seconds, so the first delivery usually finds
 *   them still live and throws: the control lane retries with a growing delay, and the retry finds them ended.
 * - Nothing is deleted while a machine may still run: a row the reaper or the hub needs to end it would be gone.
 * - Then the cells holding data of the organization at rest are asked to remove it (CellDataPurger) and the command
 *   waits for every one that is connected; the evidence and the rows go only after, so a cell that refused (a claim
 *   still live on it) is asked again by the retry. A cell that is offline is not waited for and is logged
 *   (`cellsUnreached`); reaching it when it returns needs the hub's per-cell purge record, which is not built.
 * - The Run streams the hub keeps as files (RUNTIME_STREAM_STORE=file, or files from before a switch to Postgres) are on
 *   the hub's directory, which the worker does not mount: the hub removes them when asked (RunStreamPurger,
 *   `runStreamFiles` in the summary), before the evidence and the rows. A hub that cannot be reached fails the delivery;
 *   a hub without the route (older, during a deploy) is logged (`organization_purge.run_streams_not_asked`) and not waited for.
 * - The saved snapshots of the organization's environment templates (a provider's copy of a whole disk) are named by the
 *   template rows alone, and runtime-fleet holds the provider's key: the store queues each name for the fleet before the
 *   rows go (`runtime_snapshot_removals`, `snapshotsQueued` in the summary), and the fleet's rebuild pass removes them.
 * - Idempotent: a second command, or a retry after a partial delete, finds the rest (the evidence and every
 *   statement are deletes by prefix or by the organization).
 * - The summary names the organization and counts only.
 */
export class OrganizationPurgeRequestedHandler implements CommandHandler {
    readonly event = RuntimeCommandName.OrganizationPurgeRequested;
    private readonly logger = new Logger('OrganizationPurge');

    constructor(
        private readonly engine: Pick<RunEngine, 'stop'>,
        private readonly projection: Pick<RunProjectionStore, 'listLive'>,
        private readonly purge: OrganizationPurgeStore,
        private readonly releaser: ClaimReleaser,
        /** Null when no evidence store is configured: there is no object to delete. */
        private readonly evidence: Pick<EvidenceStore, 'deletePrefix' | 'deleteSources'> | null,
        /** Null when the worker has no hub to ask (no cell holds anything). */
        private readonly cells: CellDataPurger | null = null,
        /** Null when the worker has no hub to ask: no stream file is kept by one. */
        private readonly streams: RunStreamPurger | null = null,
    ) {}

    async handle(body: Record<string, unknown>) {
        const p = RuntimeOrganizationPurgeRequestedSchema.safeParse(body);
        if (!p.success) return { invalid: 'invalid organization purge', detail: p.error.message };
        const organizationId = p.data.organizationId;

        for (const r of await this.projection.listLive(organizationId)) {
            await this.engine.stop(
                { runId: r.runId, attempt: r.attempt, organizationId: r.organizationId, correlationId: r.correlationId, headSha: r.headSha },
                'cancelled',
                'organization data purged',
            );
        }
        // Pools stop taking demand, so runtime-fleet drains their hosts; a host that is not terminated yet stays (hostsKept).
        const cordoned = await this.purge.cordonPools(organizationId);
        let releaseFailures = 0;
        for (const c of await this.purge.liveClaims(organizationId)) {
            await this.releaser.release({ claimId: c.claimId, organizationId, runId: c.runId }).catch(() => {
                releaseFailures++;
            });
        }

        const [liveRuns, liveClaims] = [(await this.projection.listLive(organizationId)).length, (await this.purge.liveClaims(organizationId)).length];
        if (liveRuns || liveClaims) {
            this.logger.warn({ msg: 'organization_purge.waiting', organizationId, reason: p.data.reason, liveRuns, liveClaims, releaseFailures });
            throw new OrganizationPurgeNotReadyError(liveRuns, liveClaims);
        }

        // Data at rest on the cells goes before the rows that find them; a pending cell retries the whole command.
        const cellData = this.cells ? await this.cells.purge(organizationId) : { cellsPending: 0, cellsPurged: 0 };
        if (cellData.cellsPending) {
            this.logger.warn({ msg: 'organization_purge.waiting_cells', organizationId, reason: p.data.reason, cellsPending: cellData.cellsPending, cellsPurged: cellData.cellsPurged });
            throw new OrganizationPurgeNotReadyError(0, 0, cellData.cellsPending);
        }

        // The hub's stream files, then the evidence: a failure of either retries the command with every row still in place.
        const runStreamFiles = this.streams ? await this.streams.purge(organizationId) : undefined;
        if (runStreamFiles === null) this.logger.warn({ msg: 'organization_purge.run_streams_not_asked', organizationId, reason: 'the hub has no run-streams-purge route' });
        const evidenceObjects = this.evidence ? await this.evidence.deletePrefix(`${organizationId}/`) : 0;
        // The staged source tarballs (`sources/<org>/`): shared by the org's claims, so no release ever deleted them.
        const sourceObjects = (await this.evidence?.deleteSources?.(organizationId)) ?? 0;
        const { deleted, hostsKept, snapshotsQueued } = await this.purge.deleteOrganization(organizationId);
        const rows = Object.values(deleted).reduce((a, b) => a + b, 0);
        this.logger.log({ msg: 'organization_purge.done', organizationId, reason: p.data.reason, rows, tables: deleted, evidenceObjects, sourceObjects, runStreamFiles, poolsCordoned: cordoned, hostsKept, snapshotsQueued, cellsPurged: cellData.cellsPurged });
        if (hostsKept) this.logger.warn({ msg: 'organization_purge.hosts_kept', organizationId, hostsKept });
    }
}
