import { SessionOpenRequestSchema } from '@libs/runtime/contracts/login-session';
import { ClaimBindingSchema } from '@libs/runtime/contracts/environment-bindings';
import { BrowserExploreRequestSchema } from '@libs/runtime/contracts/browser-exploration';
import { MemberCleanupPendingError } from '../../shared/errors';
import { Body, Controller, Get, HttpCode, HttpException, Inject, NotFoundException, Param, Post, UseGuards, UseInterceptors } from '@nestjs/common';
import { z } from 'zod';

import { ProbeSchema } from '@libs/runtime/probe';
import { CANARY_SLOTS, ClaimCanarySchema, ClaimRecipeSchema, ClaimRunIdentitySchema, claimReposError, ClaimSourceRequestSchema, EvidenceRequestSchema, ExercisedRequestSchema, MachineSizeSchema, MessageBodySchemas, ProbeHoldSchema, RepoRefSchema, MAX_TOOL_LAYERS, SandboxOpCheckedSchema, sandboxSnapshotError, SNAPSHOT_PURPOSES, SnapshotIdSchema, SnapshotKeySchema, ToolLayerPlanSchema } from '@libs/runtime/protocol';
import { CLAIM_CONSUMERS } from '@libs/runtime/contracts/enums';
import { IsolationMinimumSchema } from '@libs/runtime/contracts/isolation';
import { ClaimSubmoduleSchema, EXEC_SERVICE_PATTERN, MAX_CLAIM_SUBMODULES } from '@libs/runtime/protocol/messages';
import { MAX_HEALTH_TIMEOUT_SECONDS } from '@libs/runtime/protocol/recipe';
import { PreviewIdSchema } from '@libs/runtime/contracts/preview';
import { MAX_WORKSPACE_REPOSITORIES, REPOSITORY_ALIAS_PATTERN } from '@libs/runtime/contracts/workspace';
import { ExposeSchema, RUN_STREAM_EVENT_TYPES } from '@libs/runtime/run';

import { WorkerAuthGuard } from '../../shared/identity/internal-auth.guard';
import { CellHub } from '../cell-hub';
import { CellUnavailableError, ClaimRef, ClaimScopeError } from '../hub-types';
import { parseBody } from './parse-body';
import { TraceContextInterceptor } from './trace-context.interceptor';
import {
    PhysicalAdmissionRequestSchema,
    PhysicalAdmissionTicketSchema,
} from './admission.schema';
import { CommitShaSchema } from '@libs/runtime/contracts/commit-sha';

// Worker → hub, on the internal listener only (§1b "Do worker ao hub"). Every
// claim route names the tenant (organizationId, and the Run when there is
// one); the hub checks it against the claim row and answers 404 on a mismatch.

import { RepoSourceSchema, SOURCE_PRIMARY } from '../../shared/evidence/source-objects';

const Sha = CommitShaSchema;
const Id = z.string().min(1).max(256);
const Tenant = { organizationId: Id, runId: Id.nullable().optional() };
const Consumer = z.enum(CLAIM_CONSUMERS);

/**
 * A member repository of an acquire: the protocol's ClaimRepo, with the hub's source object (repoSource, from the
 * worker's staging of a source ticket: key, SHA-256 and size) in place of the cell's `'hub'`. Exactly one of repoToken
 * and repoSource; or the forge's signed link ({ kind: 'link', url }). The claim service checks the key is this org's
 * and of the member's commit (isSourceKeyOf), and a link is pinned to it (sourceLinkCommit).
 */
const AcquireRepoSchema = z
    .strictObject({
        alias: z.string().regex(REPOSITORY_ALIAS_PATTERN),
        repo: RepoRefSchema,
        sha: Sha,
        repoToken: z.string().min(1).max(8_192).optional(),
        repoSource: RepoSourceSchema.optional(),
    })
    .refine((r) => (r.repoToken === undefined) !== (r.repoSource === undefined), { message: 'a repository has a download token or a source object, exactly one', path: ['repoToken'] })
    .refine((r) => r.repoSource === undefined || r.alias !== SOURCE_PRIMARY, { message: `the alias ${SOURCE_PRIMARY} is the claim's own repository's`, path: ['alias'] });

const AcquireBody = z.strictObject({
    organizationId: Id,
    environmentId: Id,
    runId: Id.optional(),
    imageId: z.string().optional(),
    ref: z.strictObject({ side: z.enum(['base', 'pr', 'setup']), sha: Sha }),
    // A sandbox claim has its own route (SandboxAcquireBody).
    consumer: Consumer.exclude(['sandbox']),
    idempotencyKey: z.string().min(1).max(256),
    expose: z.array(ExposeSchema),
    repo: RepoRefSchema,
    // Exactly one: the token the cell downloads from the forge with, or the object the hub serves it (feature hubSource).
    repoToken: z.string().min(1).optional(),
    repoSource: RepoSourceSchema.optional(),
    diagnosticHold: z.boolean().optional(),
    seedsCache: z.boolean().optional(),
    skipBake: z.boolean().optional(),
    // A Run-mode suite shard: wait for the PR image the Run's PR side publishes, and never build the PR itself.
    awaitPrImage: z.boolean().optional(),
    // With awaitPrImage: the suite's deadline (epoch ms); the hub's wait for the image ends there at the latest.
    prImageDeadlineAt: z.number().int().positive().optional(),
    // A CI-mode suite's builder shard: its PR side pushes the image the other shards await (e2e-suites.md 10.3a).
    buildsPrImage: z.boolean().optional(),
    // With awaitPrImage: refuse once no builder has started the image for this long (a CI suite's shard then builds itself).
    prImageNoBuilderMs: z.number().int().positive().max(3_600_000).optional(),
    // A Run's claim: the setup's measured boot, which stretches the ready wait (readyTimeoutMinutes); the hub clamps it.
    setupBootMs: z.number().int().positive().max(86_400_000).optional(),
    recipe: ClaimRecipeSchema.optional(),
    size: MachineSizeSchema.optional(),
    // The size the environment chose, before a host of its own turned `size` into its grant: recorded for billing only.
    contractedSize: MachineSizeSchema.optional(),
    // The least isolation the claim runs under (isolation-architecture.md C1): a cell that does not satisfy it blocks the claim.
    isolation: IsolationMinimumSchema.optional(),
    canaries: z.array(ClaimCanarySchema).max(CANARY_SLOTS.length).optional(),
    identity: ClaimRunIdentitySchema.optional(),
    admission: PhysicalAdmissionTicketSchema.optional(),
    environmentBindings: z.array(ClaimBindingSchema).min(1).max(128).optional(),
    forkPullRequest: z.boolean().optional(),
    previewSecrets: z.boolean().optional(),
    // The other repositories of a multi-repository environment (claim.acquire repos).
    repos: z.array(AcquireRepoSchema).min(1).max(MAX_WORKSPACE_REPOSITORIES - 1).optional(),
    // The claim's repository's git submodules the recipe lists (claim.acquire submodules).
    submodules: z.array(ClaimSubmoduleSchema).min(1).max(MAX_CLAIM_SUBMODULES).optional(),
})
    .refine((b) => claimReposError(b.repos) === undefined, { message: 'each repository of a claim has its own alias', path: ['repos'] })
    .refine((b) => (b.repoToken === undefined) !== (b.repoSource === undefined), { message: 'a claim has a download token or a source object, exactly one', path: ['repoToken'] });
const SandboxAcquireBody = z.strictObject({
    organizationId: Id,
    idempotencyKey: z.string().min(1).max(256),
    // The hosts the caller fetches from (the git host); the hub adds the org's approved hosts.
    egressAllow: z.array(z.string().min(1).max(253).regex(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/)).max(16).optional(),
    size: MachineSizeSchema.optional(),
    // The org's secrets as placeholders (SandboxOpen.secrets): only when asked.
    secrets: z.boolean().optional(),
    // Memory snapshots (SandboxOpen prepares, templateKey, resumeFrom).
    prepares: z.boolean().optional(),
    templateKey: SnapshotKeySchema.optional(),
    resumeFrom: SnapshotIdSchema.optional(),
    // The CLI installs the caller plans (SandboxOpen.toolLayers); their registry hosts stay in egressAllow, as an install needs them.
    toolLayers: z.array(ToolLayerPlanSchema).min(1).max(MAX_TOOL_LAYERS).optional(),
}).refine((b) => sandboxSnapshotError({ ...b, secrets: b.secrets ? ['asked'] : undefined }) === undefined, {
    message: 'prepares needs a templateKey and no secrets; resumeFrom goes with neither',
    path: ['prepares'],
}).refine((b) => new Set((b.toolLayers ?? []).map((l) => l.id)).size === (b.toolLayers ?? []).length, {
    message: 'a tool layer id is named once',
    path: ['toolLayers'],
});
const EventBody = z.strictObject({
    organizationId: Id,
    event: z.strictObject({ type: z.enum(RUN_STREAM_EVENT_TYPES), at: z.string(), data: z.record(z.string(), z.unknown()) }),
    key: z.string().min(1).max(256).optional(),
});

/** Hub errors as HTTP: a claim of another tenant is 404, a cell out of reach 503. */
function mapped(e: unknown): never {
    // Keep 503: older workers ignore successful bodies and would release the permit early.
    if (e instanceof MemberCleanupPendingError) throw new HttpException({ code: 'member_cleanup_pending', message: 'member_cleanup_pending' }, 503);
    if (e instanceof ClaimScopeError) throw new HttpException({ code: e.code, message: 'no such claim' }, 404);
    if (e instanceof CellUnavailableError) throw new HttpException({ code: 'cell_unavailable', message: e.message }, 503);
    throw e;
}

const ref = (claimId: string, body: { organizationId: string; runId?: string | null }): ClaimRef => ({
    claimId,
    organizationId: body.organizationId,
    ...(body.runId !== undefined ? { runId: body.runId } : {}),
});

@Controller('internal')
@UseGuards(WorkerAuthGuard)
@UseInterceptors(TraceContextInterceptor)
export class InternalController {
    constructor(@Inject(CellHub) private readonly hub: CellHub) {}

    /** What this replica holds (operators, the worker's diagnostics). */
    @Get('health')
    health() {
        return { ok: true, cells: this.hub.sessionsHeld() };
    }

    @Post('cells/:cellId/admission/reserve')
    @HttpCode(200)
    async admissionReserve(
        @Param('cellId') cellId: string,
        @Body() body: unknown,
    ) {
        const request = parseBody(PhysicalAdmissionRequestSchema, body);
        return (
            this.hub.tickets?.reserve(cellId, request) ?? {
                status: 'refused',
                reason: 'unavailable',
                retryable: true,
            }
        );
    }

    @Post('cells/:cellId/admission/redeem')
    @HttpCode(200)
    async admissionRedeem(
        @Param('cellId') cellId: string,
        @Body() body: unknown,
    ) {
        const ticket = parseBody(PhysicalAdmissionTicketSchema, body);
        return {
            ok:
                ticket.cellId === cellId &&
                !!(await this.hub.tickets?.redeem(ticket)),
        };
    }

    @Post('cells/:cellId/admission/cancel')
    @HttpCode(200)
    async admissionCancel(
        @Param('cellId') cellId: string,
        @Body() body: unknown,
    ) {
        const ticket = parseBody(PhysicalAdmissionTicketSchema, body);
        if (ticket.cellId === cellId) await this.hub.tickets?.cancel(ticket).catch(mapped);
        return { ok: true };
    }

    @Post('cells/:cellId/admission/retarget-setup')
    @HttpCode(200)
    async admissionRetargetSetup(
        @Param('cellId') cellId: string,
        @Body() body: unknown,
    ) {
        const { ticket, idempotencyKey } = parseBody(
            z.strictObject({
                ticket: PhysicalAdmissionTicketSchema,
                idempotencyKey: Id,
            }),
            body,
        );
        return ticket.cellId === cellId && this.hub.tickets
            ? this.hub.tickets.retargetSetup(ticket, idempotencyKey)
            : { ok: false, reason: 'owner_changed' };
    }

    /** An approved egress host: the environment's full allowlist goes to its live claims on this replica. */
    @Post('environments/:environmentId/egress-policy')
    @HttpCode(200)
    async egressPolicy(@Param('environmentId') environmentId: string, @Body() body: unknown) {
        const { organizationId, allow } = parseBody(z.strictObject({ organizationId: Id, allow: z.array(z.string().min(1).max(253)).max(256) }), body);
        return { claims: await this.hub.pushEgressPolicy(organizationId, environmentId, allow) };
    }

    /**
     * The org purge's cell leg (docs/runtime/persistent-state.md D13): org.purge to the cells of this replica that
     * may hold data of the organization, and how many have acknowledged. The worker calls every replica and
     * asks again until none is pending.
     */
    @Post('organizations/:organizationId/cell-data-purge')
    @HttpCode(200)
    async purgeCellData(@Param('organizationId') organizationId: string) {
        return this.hub.purgeOrganizationData(parseBody(Id, organizationId));
    }

    /**
     * The org purge's stream leg: the Run streams this hub keeps as files (RUNTIME_STREAM_DIR) for the organization are
     * removed, and the answer says how many. With the streams in Postgres and no file left, there is nothing to remove.
     */
    @Post('organizations/:organizationId/run-streams-purge')
    @HttpCode(200)
    async purgeRunStreams(@Param('organizationId') organizationId: string) {
        return { deleted: await this.hub.purgeRunStreams(parseBody(Id, organizationId)) };
    }

    @Post('cells/:cellId/acquire')
    @HttpCode(200)
    async acquire(@Param('cellId') cellId: string, @Body() body: unknown) {
        return this.hub.acquire(cellId, parseBody(AcquireBody, body)).catch(mapped);
    }

    /** A code sandbox on the cell (docs/runtime/sandbox.md): sandbox.acquire, answered like an acquire. */
    @Post('cells/:cellId/sandbox')
    @HttpCode(200)
    async acquireSandbox(@Param('cellId') cellId: string, @Body() body: unknown) {
        return this.hub.acquireSandbox(cellId, parseBody(SandboxAcquireBody, body)).catch(mapped);
    }

    /** One sandbox.op (exec or a file) on a sandbox claim; audited per org by the hub. */
    @Post('claims/:claimId/sandbox-op')
    @HttpCode(200)
    async sandboxOp(@Param('claimId') claimId: string, @Body() body: unknown) {
        const b = parseBody(z.strictObject({ ...Tenant, stepId: z.uuid(), op: SandboxOpCheckedSchema }), body);
        return this.hub.sandboxOp(ref(claimId, b), b.stepId, b.op).catch(mapped);
    }

    /** Seals a sandbox claim's egress for good (egress.policy sealed); org-scoped like the op route. */
    @Post('claims/:claimId/sandbox-seal')
    @HttpCode(200)
    async sealSandbox(@Param('claimId') claimId: string, @Body() body: unknown) {
        const b = parseBody(z.strictObject(Tenant), body);
        return this.hub.sealSandboxEgress(ref(claimId, b)).catch(mapped);
    }

    /** Where a claim's preparation is (its cell's claim.progress), for the worker's setup view. */
    @Post('claims/:claimId/progress')
    @HttpCode(200)
    progress(@Param('claimId') claimId: string, @Body() body: unknown) {
        const b = parseBody(z.strictObject(Tenant), body);
        const p = this.hub.claimProgress(claimId, b.organizationId);
        if (!p) throw new NotFoundException('no progress for this claim');
        return p;
    }

    @Post('claims/:claimId/probe')
    @HttpCode(200)
    async probe(@Param('claimId') claimId: string, @Body() body: unknown) {
        const b = parseBody(z.strictObject({ ...Tenant, probe: ProbeSchema, stepId: z.uuid(), evidence: EvidenceRequestSchema.optional(), hold: ProbeHoldSchema.optional() }), body);
        return this.hub.probe(ref(claimId, b), b.probe, b.stepId, b.evidence, b.hold).catch(mapped);
    }

    @Post('claims/:claimId/browser-explore')
    @HttpCode(200)
    async exploreBrowser(@Param('claimId') claimId: string, @Body() body: unknown) {
        const b = parseBody(z.strictObject({ ...Tenant, request: BrowserExploreRequestSchema, stepId: z.uuid() }), body);
        return this.hub.exploreBrowser(ref(claimId, b), b.request, b.stepId).catch(mapped);
    }

    @Post('claims/:claimId/session-open')
    @HttpCode(200)
    async openSession(@Param('claimId') claimId: string, @Body() body: unknown) {
        const b = parseBody(z.strictObject({ ...Tenant, request: SessionOpenRequestSchema, stepId: z.uuid() }), body);
        return this.hub.openSession(ref(claimId, b), b.request, b.stepId).catch(mapped);
    }

    @Post('claims/:claimId/exec')
    @HttpCode(200)
    async exec(@Param('claimId') claimId: string, @Body() body: unknown) {
        const b = parseBody(
            z.strictObject({
                ...Tenant,
                stepId: z.uuid(),
                command: z.string().min(1).max(16_384),
                cwd: z.string().max(1_024).optional(),
                timeoutMs: z.number().int().min(1).max(600_000),
                evidence: EvidenceRequestSchema.optional(),
                suiteBindings: z.literal(true).optional(),
                executionScope: z.literal('workload').optional(),
                repository: z.string().regex(REPOSITORY_ALIAS_PATTERN).optional(),
                service: z.string().regex(EXEC_SERVICE_PATTERN).optional(),
            }),
            body,
        );
        return this.hub
            .exec(ref(claimId, b), { ...(b.suiteBindings ? { suiteBindings: true as const } : {}), stepId: b.stepId, command: b.command, cwd: b.cwd, timeoutMs: b.timeoutMs, ...(b.evidence ? { evidence: b.evidence } : {}), ...(b.executionScope ? {executionScope:b.executionScope} : {}), ...(b.repository ? { repository: b.repository } : {}), ...(b.service ? { service: b.service } : {}) })
            .catch(mapped);
    }

    /** upload: files into the claim's checkout from the evidence store (the protocol's frame, same limits); upload_unavailable when the cell cannot take them. */
    @Post('claims/:claimId/upload')
    @HttpCode(200)
    async upload(@Param('claimId') claimId: string, @Body() body: unknown) {
        const b = parseBody(MessageBodySchemas.upload.extend(Tenant), body);
        return this.hub.upload(ref(claimId, b), { stepId: b.stepId, files: b.files }).catch(mapped);
    }

    @Post('claims/:claimId/reset')
    @HttpCode(200)
    async reset(@Param('claimId') claimId: string, @Body() body: unknown) {
        // roundSnapshotId: the claim's round snapshot (claim.snapshot round); the reset restores it (kind memory).
        // timeoutMs: how long the reset may take (the recipe's health wait); absent, the default.
        const b = parseBody(
            z.strictObject({ ...Tenant, imageId: z.string().min(1), stepId: z.uuid().optional(), roundSnapshotId: SnapshotIdSchema.optional(), timeoutMs: z.number().int().min(1_000).max(MAX_HEALTH_TIMEOUT_SECONDS * 1_000).optional() }),
            body,
        );
        return this.hub.reset(ref(claimId, b), b.imageId, b.stepId, b.roundSnapshotId, b.timeoutMs).catch(mapped);
    }

    /** claim.snapshot: the claim's workload kept as a memory snapshot; 409 when the cell refuses. */
    @Post('claims/:claimId/snapshot')
    @HttpCode(200)
    async snapshot(@Param('claimId') claimId: string, @Body() body: unknown) {
        const b = parseBody(z.strictObject({ ...Tenant, stepId: z.uuid(), purpose: z.enum(SNAPSHOT_PURPOSES) }), body);
        return this.hub.snapshot(ref(claimId, b), b.stepId, b.purpose).catch(mapped);
    }

    /**
     * claim.exercised on the PR claim: `{ exercised }` with the cell's counts, null when the cell
     * does not name exercisedLines (nothing was sent); an EnvError when the claim or its cell is gone.
     */
    @Post('claims/:claimId/exercised')
    @HttpCode(200)
    async exercised(@Param('claimId') claimId: string, @Body() body: unknown) {
        const b = parseBody(z.strictObject({ ...Tenant, stepId: z.uuid(), exercised: ExercisedRequestSchema }), body);
        const r = await this.hub.exercised(ref(claimId, b), b.stepId, b.exercised).catch(mapped);
        return r && 'code' in r ? r : { exercised: r ?? null };
    }

    /**
     * claim.source on the base claim: `{ source }` with what its checkout holds, null when the cell
     * does not name claimSource (nothing was sent) or could not read it; an EnvError when the claim or its cell is gone.
     */
    @Post('claims/:claimId/source')
    @HttpCode(200)
    async source(@Param('claimId') claimId: string, @Body() body: unknown) {
        const b = parseBody(z.strictObject({ ...Tenant, stepId: z.uuid(), source: ClaimSourceRequestSchema }), body);
        const r = await this.hub.source(ref(claimId, b), b.stepId, b.source).catch(mapped);
        return r && 'code' in r ? r : { source: r ?? null };
    }

    /** image.bake for the setup claim's default-branch commit (S-52); 409 when refused. */
    @Post('claims/:claimId/bake')
    @HttpCode(200)
    async bake(@Param('claimId') claimId: string, @Body() body: unknown) {
        // The tenant like every claim route: the worker sends it on each one.
        const { runId: _runId, ...req } = parseBody(
            z.strictObject({ ...Tenant, environmentId: Id, recipeSha: z.string().min(1).max(128), sha: Sha, refsDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/).optional() }),
            body,
        );
        const r = await this.hub.bake({ ...req, claimId });
        if (r.status === 'refused') throw new HttpException(r, 409);
        return r;
    }

    /** snapshot.forget to the cell: the org's sessions of a closed PR; 409 when the cell refuses. */
    @Post('cells/:cellId/forget-sessions')
    @HttpCode(200)
    async forgetSessions(@Param('cellId') cellId: string, @Body() body: unknown) {
        const req = parseBody(z.strictObject({ organizationId: Id, snapshotIds: z.array(SnapshotIdSchema).min(1).max(64) }), body);
        const r = await this.hub.forgetSessions(cellId, req).catch(mapped);
        if (r.status === 'refused') throw new HttpException(r, 409);
        return r;
    }

    @Post('cells/:cellId/pool-target')
    @HttpCode(200)
    async poolTarget(@Param('cellId') cellId: string, @Body() body: unknown) {
        const req = parseBody(
            z.strictObject({
                organizationId: Id,
                environmentId: Id,
                imageId: z.string().min(1),
                size: z.number().int().min(0).max(100),
                machineSize: MachineSizeSchema.optional(),
                claimId: z.string().optional(),
            }),
            body,
        );
        const r = await this.hub.poolTarget(cellId, req).catch(mapped);
        if (r.status === 'refused') throw new HttpException(r, 409);
        return r;
    }

    @Post('claims/:claimId/release')
    @HttpCode(200)
    async release(@Param('claimId') claimId: string, @Body() body: unknown) {
        await this.hub.release(ref(claimId, parseBody(z.strictObject(Tenant), body))).catch(mapped);
        return { ok: true };
    }

    /** claim.renew while the claim's Run still works: the new lease, or `gone` when there is nothing to keep. */
    @Post('claims/:claimId/renew')
    @HttpCode(200)
    async renew(@Param('claimId') claimId: string, @Body() body: unknown) {
        const b = parseBody(z.strictObject({ ...Tenant, consumer: Consumer }), body);
        return this.hub.renewLease(ref(claimId, b), b.consumer).catch(mapped);
    }

    /** A preview claim serves this preview id (docs/runtime/preview-urls.md §9.1): preview.tunnel, then preview.route. */
    @Post('claims/:claimId/preview-route')
    @HttpCode(200)
    async previewRoute(@Param('claimId') claimId: string, @Body() body: unknown) {
        const b = parseBody(
            z.strictObject({
                ...Tenant,
                previewId: PreviewIdSchema,
                target: z.strictObject({ service: z.string().min(1).max(128), port: z.number().int().min(1).max(65_535) }),
                until: z.iso.datetime(),
            }),
            body,
        );
        return this.hub.previewRoute(ref(claimId, b), { previewId: b.previewId, target: b.target, until: b.until }).catch(mapped);
    }

    @Post('claims/:claimId/preview-unroute')
    @HttpCode(200)
    async previewUnroute(@Param('claimId') claimId: string, @Body() body: unknown) {
        const b = parseBody(z.strictObject({ ...Tenant, previewId: PreviewIdSchema }), body);
        await this.hub.previewUnroute(ref(claimId, b), b.previewId).catch(mapped);
        return { ok: true };
    }

    @Post('runs/:runId/events')
    @HttpCode(200)
    async event(@Param('runId') runId: string, @Body() body: unknown) {
        const { organizationId, event, key } = parseBody(EventBody, body);
        await this.hub.appendRunEvent(organizationId, runId, event, key);
        return { ok: true };
    }
}
