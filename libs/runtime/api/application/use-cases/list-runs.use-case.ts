import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';

import { Action, ResourceType } from '@libs/identity/domain/permissions/enums/permissions.enum';
import type { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';
import type { RuntimeRunProjection } from '@libs/runtime/run';
import { testedEntryPointCount } from '@libs/runtime/run/tested-entry-points';

import { listRunSummaries, RUNTIME_RUN_PROJECTION_STORE, type RunReportEachFields, type RunSummaryReader } from '../../domain/ports';
import type { RuntimeRunCost } from '../../domain/run-cost';
import { RuntimeEnvironmentMembers } from '../environment-members.service';
import { RuntimeRunCostService } from '../run-cost.service';
import type { RuntimeAuthorization } from '../run-access.service';
import { publicRunCheck } from '../run-public-view';

export interface RuntimeRunSummary {
    runId: string;
    attempt: number;
    repositoryId: string;
    repositoryName: string;
    prNumber: number;
    headSha: string;
    baseBranch?: string;
    /** The PR's title as the Run recorded it (untrusted, one clean line); absent on older Runs. */
    prTitle?: string;
    state: RuntimeRunProjection['state'];
    verdictState?: RuntimeRunProjection['verdictState'];
    phase?: string;
    check: { conclusion: string; title: string };
    /**
     * The PR's entry points a probe compared on both versions (testedEntryPointCount), as the Run page and the
     * pull requests list count them: a partly tested Run at 0 reads "Nothing tested".
     */
    tested: number;
    cellOwner?: RuntimeRunProjection['cellOwner'];
    requestedAt: string;
    finishedAt?: string;
    /** Machine time and LLM tokens at list prices: an estimate (§11, PR 5). Absent where it was not computed. */
    cost?: RuntimeRunCost;
}

export const toRunSummary = (r: RuntimeRunProjection, cost?: RuntimeRunCost): RuntimeRunSummary => ({
    runId: r.runId,
    attempt: r.attempt,
    repositoryId: r.repositoryId,
    repositoryName: r.repositoryName,
    prNumber: r.prNumber,
    headSha: r.headSha,
    ...(r.baseBranch === undefined ? {} : { baseBranch: r.baseBranch }),
    ...(r.prTitle === undefined ? {} : { prTitle: r.prTitle }),
    state: r.state,
    verdictState: r.verdictState,
    phase: r.phase,
    check: publicRunCheck(r),
    tested: testedEntryPointCount([...(r.findings ?? []), ...(r.probes ?? [])]),
    cellOwner: r.cellOwner,
    requestedAt: r.requestedAt,
    finishedAt: r.finishedAt,
    ...(cost ? { cost } : {}),
});

const MAX_LIMIT = 200;

/** The fields of the report a summary and its cost read: the rest (findings, probes, steps) stays in the store. */
export const RUN_SUMMARY_REPORT_FIELDS = ['prTitle', 'check', 'reason', 'cellOwner', 'bootingAt'] as const;
/** Of each finding and probe, the two keys the tested count reads: their evidence stays in the store. */
export const RUN_SUMMARY_EACH_FIELDS: RunReportEachFields = { findings: ['entryPoint', 'verdict'], probes: ['entryPoint', 'verdict'] };

/** GET /runtime/runs?repositoryId=&prNumber= — Runs of the caller's org, cut to the repos the caller can read. */
@Injectable()
export class ListRuntimeRunsUseCase {
    constructor(
        @Inject(RUNTIME_RUN_PROJECTION_STORE)
        private readonly runs: RunSummaryReader,
        @Inject(AuthorizationService)
        private readonly authorization: RuntimeAuthorization,
        private readonly costs: RuntimeRunCostService,
        // Required by Nest; made without it (the older tests), a Run is read by its own repository only.
        @Inject(RuntimeEnvironmentMembers)
        private readonly members?: RuntimeEnvironmentMembers,
    ) {}

    /**
     * The Runs whose every repository the caller may read: a Run of an
     * environment of several repositories ran with all their code.
     */
    private async readable(organizationId: string, runs: RuntimeRunProjection[], scope: string[] | null): Promise<RuntimeRunProjection[]> {
        if (scope === null || !this.members) return runs;
        // Every environment of the page in one read of the membership table.
        const byEnvironment = await this.members.repositoryIdsOfEnvironments(organizationId, new Map(runs.map((r) => [r.environmentId, []])));
        return runs.filter((r) => [r.repositoryId, ...(byEnvironment.get(r.environmentId) ?? [])].every((id) => scope.includes(id)));
    }

    private async withCost(runs: RuntimeRunProjection[]): Promise<RuntimeRunSummary[]> {
        const costs = await this.costs.forRuns(runs);
        return runs.map((r) => toRunSummary(r, costs.get(r.runId)));
    }

    async execute(input: { user: Partial<IUser>; repositoryId?: string; prNumber?: number; limit?: number }): Promise<RuntimeRunSummary[]> {
        const organizationId = input.user?.organization?.uuid;
        if (!organizationId) throw new NotFoundException('Organization not found');
        const limit = input.limit === undefined ? 50 : Number(input.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
            throw new BadRequestException(`limit must be an integer between 1 and ${MAX_LIMIT}`);
        }
        const prNumber = input.prNumber === undefined ? undefined : Number(input.prNumber);
        if (prNumber !== undefined && (!Number.isInteger(prNumber) || prNumber < 1)) {
            throw new BadRequestException('prNumber must be a positive integer');
        }
        if (prNumber !== undefined && !input.repositoryId) throw new BadRequestException('prNumber needs repositoryId');

        if (input.repositoryId) {
            await this.authorization.ensure({
                user: input.user,
                action: Action.Read,
                resource: ResourceType.RuntimeRun,
                repoIds: [input.repositoryId],
            });
            const runs = await listRunSummaries(this.runs, { organizationId, repositoryId: input.repositoryId, prNumber, limit }, RUN_SUMMARY_REPORT_FIELDS, RUN_SUMMARY_EACH_FIELDS);
            const scope = this.members ? await this.authorization.getRepositoryScope({ user: input.user, action: Action.Read, resource: ResourceType.RuntimeRun }) : null;
            return this.withCost(await this.readable(organizationId, runs, scope));
        }

        const scope = await this.authorization.getRepositoryScope({
            user: input.user,
            action: Action.Read,
            resource: ResourceType.RuntimeRun,
        });
        if (scope !== null && scope.length === 0) return [];
        // The repository scope goes into the query: cutting the org's latest Runs would hide a scoped user's own.
        const runs = await listRunSummaries(this.runs, { organizationId, limit, ...(scope === null ? {} : { repositoryIds: scope }) }, RUN_SUMMARY_REPORT_FIELDS, RUN_SUMMARY_EACH_FIELDS);
        return this.withCost(await this.readable(organizationId, runs, scope));
    }
}
