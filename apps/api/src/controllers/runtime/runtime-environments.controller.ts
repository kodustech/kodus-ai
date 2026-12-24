import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { EnvironmentConfigurationUseCase } from '@libs/runtime/api/application/use-cases/environment-configuration.use-case';
import { RUNTIME_PRINCIPAL } from '@libs/runtime/api/infrastructure/runtime-reader.guard';
import { SuiteCatalogUseCases } from '@libs/runtime/api/application/use-cases/suite-catalog.use-cases';
import { BadRequestException, ForbiddenException, Body, Controller, Delete, Get, HttpCode, Param, Patch, Query, Post, Put, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { Public } from '@libs/identity/infrastructure/adapters/services/auth/public.decorator';
import type { UserRequest } from '@libs/core/infrastructure/config/types/http/user-request.type';
import { Role, Action, ResourceType } from '@libs/identity/domain/permissions/enums/permissions.enum';
import { AppliesConnectionScope, CheckPolicies, PolicyGuard } from '@libs/identity/infrastructure/adapters/services/permissions/policy.guard';
import { checkPermissions } from '@libs/identity/infrastructure/adapters/services/permissions/policy.handlers';
import {
    CreateRuntimeEnvironmentUseCase,
    GetRuntimeEnvironmentUseCase,
    ListEnvironmentBlockersUseCase,
    ListEnvironmentStatusesUseCase,
    ListRuntimeEnvironmentsUseCase,
    RequestEnvironmentSetupUseCase,
    RetryEnvironmentTemplateUseCase,
    UpdateEnvironmentRecipeUseCase,
    UpdateEnvironmentSettingsUseCase,
} from '@libs/runtime/api/application/use-cases/environments.use-cases';
import { ApplyBlockerFixUseCase } from '@libs/runtime/api/application/use-cases/apply-blocker-fix.use-case';
import { RuntimeCliOrJwtGuard } from '@libs/runtime/api/infrastructure/runtime-cli-auth.guard';

import { ProposeInferredRecipeUseCase } from '@libs/runtime/api/application/use-cases/propose-inferred-recipe.use-case';
import { ListEnvironmentLessonsUseCase, UpdateEnvironmentLessonUseCase } from '@libs/runtime/api/application/use-cases/lessons.use-cases';
import { SimulateRuntimeRunUseCase } from '@libs/runtime/api/application/use-cases/simulate.use-case';
import { EnvironmentRepositoriesUseCase } from '@libs/runtime/api/application/use-cases/environment-repositories.use-cases';
import { GetRuntimeEnvironmentSuiteUseCase, SuiteBenchmarkUseCase, ResumeSuiteSelectionUseCase } from '@libs/runtime/api/application/use-cases/suite.use-cases';

import { ApiStandardResponses } from '../../docs/api-standard-responses.decorator';
import {
    CreateFlowDto,
    UpdateFlowDto,
    VersionedFlowDto,
    SetFlowSpecsDto,
    ToggleSuiteSpecDto,
    ToggleSuiteTestDto,
    SetSuiteTestPolicyDto,
    SetSuiteQuarantinePolicyDto,
    AddEnvironmentRepositoryDto,
    ApplyBlockerFixDto,
    CreateRuntimeEnvironmentDto,
    SimulateRunDto,
    SuiteBenchmarkDto,
    UpdateEnvironmentRecipeDto,
    UpdateEnvironmentRepositoryDto,
    UpdateEnvironmentSettingsDto,
} from './runtime.dto';
import { RuntimeReleaseGuard } from './runtime-release.guard';

/**
 * Kody Runtime environments (§7): read from the product table and the Run
 * projection; another org's environment is 404. Dashboard JWT only: a team
 * CLI key is refused here (RuntimeCliOrJwtGuard) and reaches environments
 * through the `/mcp/env` tools, scoped to its capability, team and repositories.
 */
@ApiTags('Kody Runtime')
@ApiStandardResponses()
@ApiBearerAuth('jwt')
@Public()
@Controller('runtime/environments')
@UseGuards(RuntimeCliOrJwtGuard, RuntimeReleaseGuard, PolicyGuard)
export class RuntimeEnvironmentsController {
    constructor(
        private readonly listEnvironmentsUseCase: ListRuntimeEnvironmentsUseCase,
        private readonly getEnvironmentUseCase: GetRuntimeEnvironmentUseCase,
        private readonly listBlockersUseCase: ListEnvironmentBlockersUseCase,
        private readonly createEnvironmentUseCase: CreateRuntimeEnvironmentUseCase,
        private readonly requestSetupUseCase: RequestEnvironmentSetupUseCase,
        private readonly retryTemplateUseCase: RetryEnvironmentTemplateUseCase,
        private readonly applyBlockerFixUseCase: ApplyBlockerFixUseCase,
        private readonly proposeInferredRecipeUseCase: ProposeInferredRecipeUseCase,
        private readonly listLessonsUseCase: ListEnvironmentLessonsUseCase,
        private readonly updateLessonUseCase: UpdateEnvironmentLessonUseCase,
        private readonly updateEnvironmentSettingsUseCase: UpdateEnvironmentSettingsUseCase,
        private readonly updateEnvironmentRecipeUseCase: UpdateEnvironmentRecipeUseCase,
        private readonly simulateRunUseCase: SimulateRuntimeRunUseCase,
        private readonly repositoriesUseCase: EnvironmentRepositoriesUseCase,
        private readonly listStatusesUseCase: ListEnvironmentStatusesUseCase,
        private readonly environmentSuiteUseCase: GetRuntimeEnvironmentSuiteUseCase,
        private readonly suiteBenchmark: SuiteBenchmarkUseCase,
        private readonly resumeSuiteSelectionUseCase: ResumeSuiteSelectionUseCase,
        private readonly catalog: SuiteCatalogUseCases,
        private readonly configurationUseCase: EnvironmentConfigurationUseCase,
    ) {}

    private configurationCaller(req: UserRequest, environmentId: string) {
        if ((req as UserRequest & { runtimePrincipal?: { kind: string } })[RUNTIME_PRINCIPAL]?.kind !== 'user') throw new ForbiddenException('Use a dashboard session for environment configuration');
        return { user: req.user, environmentId, organizationId: req.user.organization.uuid, actor: req.user.uuid, credentials: req.user.role === Role.OWNER && req.user.status === STATUS.ACTIVE };
    }

    @Get(':id/configuration')
    @AppliesConnectionScope()
    @CheckPolicies(checkPermissions({ action: Action.Read, resource: ResourceType.RuntimeEnvironment }))
    configuration(@Req() req: UserRequest, @Param('id') id: string) {
        return this.configurationUseCase.view(this.configurationCaller(req, id));
    }

    @Delete(':id/configuration/:collection/:bindingId')
    @CheckPolicies(checkPermissions({ action: Action.Update, resource: ResourceType.RuntimeEnvironment }))
    deleteBinding(@Req() req: UserRequest, @Param('id') id: string, @Param('collection') collection: string, @Body() body: Record<string, unknown>, @Param('bindingId') bindingId: string) {
        if (collection !== 'variables' && collection !== 'accounts') throw new BadRequestException('Unknown binding collection');
        return this.configurationUseCase.change(this.configurationCaller(req, id), collection, 'delete', bindingId, body);
    }

    @Post(':id/configuration/:collection/:bindingId/rotate')
    @CheckPolicies(checkPermissions({ action: Action.Update, resource: ResourceType.RuntimeEnvironment }))
    rotateBinding(@Req() req: UserRequest, @Param('id') id: string, @Param('collection') collection: string, @Body() body: Record<string, unknown>, @Param('bindingId') bindingId: string) {
        if (collection !== 'variables' && collection !== 'accounts') throw new BadRequestException('Unknown binding collection');
        return this.configurationUseCase.change(this.configurationCaller(req, id), collection, 'rotate', bindingId, body);
    }

    @Patch(':id/configuration/:collection/:bindingId')
    @CheckPolicies(checkPermissions({ action: Action.Update, resource: ResourceType.RuntimeEnvironment }))
    editBinding(@Req() req: UserRequest, @Param('id') id: string, @Param('collection') collection: string, @Body() body: Record<string, unknown>, @Param('bindingId') bindingId: string) {
        if (collection !== 'variables' && collection !== 'accounts') throw new BadRequestException('Unknown binding collection');
        return this.configurationUseCase.change(this.configurationCaller(req, id), collection, 'edit', bindingId, body);
    }

    @Post(':id/configuration/:collection')
    @CheckPolicies(checkPermissions({ action: Action.Update, resource: ResourceType.RuntimeEnvironment }))
    createBinding(@Req() req: UserRequest, @Param('id') id: string, @Param('collection') collection: string, @Body() body: Record<string, unknown>) {
        if (collection !== 'variables' && collection !== 'accounts') throw new BadRequestException('Unknown binding collection');
        return this.configurationUseCase.change(this.configurationCaller(req, id), collection, 'create', undefined, body);
    }

    @Get()
    @AppliesConnectionScope()
    @CheckPolicies(checkPermissions({ action: Action.Read, resource: ResourceType.RuntimeEnvironment }))
    @ApiOperation({ summary: 'List environments', description: 'Environments of the org with 7-day boot metrics.' })
    listEnvironments(@Req() req: UserRequest) {
        return this.listEnvironmentsUseCase.execute({ user: req.user });
    }

    // Before ':id', which would take "status" for an environment id.
    @Get('status')
    @AppliesConnectionScope()
    @CheckPolicies(checkPermissions({ action: Action.Read, resource: ResourceType.RuntimeEnvironment }))
    @ApiOperation({
        summary: 'Environment setup statuses',
        description: "Each environment's state and its setup's times, without metrics: what a screen polls while a setup runs.",
    })
    listStatuses(@Req() req: UserRequest) {
        return this.listStatusesUseCase.execute({ user: req.user });
    }

    @Post()
    @HttpCode(202)
    @CheckPolicies(checkPermissions({ action: Action.Update, resource: ResourceType.CodeReviewSettings }))
    @ApiOperation({ summary: 'Create an environment', description: 'Creates a standalone environment with name, repositories, and optional recipe stored in Kodus DB, then requests its setup.' })
    createEnvironment(@Req() req: UserRequest, @Body() body: CreateRuntimeEnvironmentDto) {
        return this.createEnvironmentUseCase.execute({
            user: req.user,
            name: body.name,
            repositoryId: body.repositoryId,
            repositories: body.repositories,
            recipe: body.recipe,
            ...(body.scope !== undefined ? { scope: body.scope } : {}),
        });
    }

    @Put(':id/recipe')
    @CheckPolicies(checkPermissions({ action: Action.Update, resource: ResourceType.RuntimeEnvironment }))
    @ApiOperation({
        summary: 'Save environment recipe',
        description: 'Validate a Cloud recipe or Git source. Set validateOnly to skip persistence and setup. Saving requests setup unless rebuild is false.',
    })
    updateRecipe(@Req() req: UserRequest, @Param('id') id: string, @Body() body: UpdateEnvironmentRecipeDto) {
        return this.updateEnvironmentRecipeUseCase.execute({
            user: req.user,
            environmentId: id,
            content: body.content,
            files: body.files,
            followDefaultBranch: body.followDefaultBranch,
            gitSource: body.gitSource,
            validateOnly: body.validateOnly,
            rebuild: body.rebuild,
        });
    }

    @Get(':id')
    @AppliesConnectionScope()
    @CheckPolicies(checkPermissions({ action: Action.Read, resource: ResourceType.RuntimeEnvironment }))
    @ApiOperation({ summary: 'Get an environment', description: 'Metrics, blocked egress and egress approvals of one environment.' })
    getEnvironment(@Req() req: UserRequest, @Param('id') id: string) {
        return this.getEnvironmentUseCase.execute({ user: req.user, environmentId: id });
    }

    @Get(':id/blockers')
    @AppliesConnectionScope()
    @CheckPolicies(checkPermissions({ action: Action.Read, resource: ResourceType.RuntimeEnvironment }))
    @ApiOperation({ summary: 'List environment blockers', description: 'Grouped by signature.' })
    listBlockers(@Req() req: UserRequest, @Param('id') id: string) {
        return this.listBlockersUseCase.execute({ user: req.user, environmentId: id });
    }

    // An owner, or a repo admin for an allow-host fix when the org lets them add hosts (D3); the use case decides.
    @Post(':id/blockers/fixes')
    @CheckPolicies(checkPermissions({ action: Action.Update, resource: ResourceType.CodeReviewSettings }))
    @ApiOperation({
        summary: 'Apply a blocker fix',
        description: 'A one-click fix runs now (allow a host, set up again); a recipe fix opens a PR with the one-field change on the default branch.',
    })
    applyBlockerFix(@Req() req: UserRequest, @Param('id') id: string, @Body() body: ApplyBlockerFixDto) {
        return this.applyBlockerFixUseCase.execute({ user: req.user, environmentId: id, signature: body.signature, fixId: body.fixId, mode: body.mode });
    }

    @Post(':id/recipe/propose')
    @CheckPolicies(checkPermissions({ action: Action.Update, resource: ResourceType.RuntimeEnvironment }))
    @ApiOperation({
        summary: 'Open the inferred recipe PR',
        description: 'The default branch has no recipe and the one Kodus inferred booted from zero on two clean machines: opens the PR that adds it.',
    })
    proposeInferredRecipe(@Req() req: UserRequest, @Param('id') id: string) {
        return this.proposeInferredRecipeUseCase.execute({ user: req.user, environmentId: id });
    }

    @Get(':id/lessons')
    @AppliesConnectionScope()
    @CheckPolicies(checkPermissions({ action: Action.Read, resource: ResourceType.RuntimeEnvironment }))
    @ApiOperation({ summary: 'List what Kody learned', description: "Lessons of this environment's repo and of the org: the fix that got a blocker past, and where it was proven." })
    listLessons(@Req() req: UserRequest, @Param('id') id: string) {
        return this.listLessonsUseCase.execute({ user: req.user, environmentId: id });
    }

    @Post(':id/lessons/:lessonId/promote')
    @HttpCode(202)
    @CheckPolicies(checkPermissions({ action: Action.Manage, resource: ResourceType.RuntimeEnvironment }))
    @ApiOperation({ summary: 'Promote a lesson to the org', description: 'The lesson then applies to every repo of the org. Org admins only (ADR-018).' })
    promoteLesson(@Req() req: UserRequest, @Param('id') id: string, @Param('lessonId') lessonId: string) {
        return this.updateLessonUseCase.execute({ user: req.user, environmentId: id, lessonId, action: 'promote' });
    }

    @Post(':id/lessons/:lessonId/retire')
    @HttpCode(202)
    @CheckPolicies(checkPermissions({ action: Action.Manage, resource: ResourceType.RuntimeEnvironment }))
    @ApiOperation({ summary: 'Retire a lesson', description: 'The lesson is no longer used. Org admins only.' })
    retireLesson(@Req() req: UserRequest, @Param('id') id: string, @Param('lessonId') lessonId: string) {
        return this.updateLessonUseCase.execute({ user: req.user, environmentId: id, lessonId, action: 'retire' });
    }

    @Post(':id/setup')
    @HttpCode(202)
    @CheckPolicies(checkPermissions({ action: Action.Update, resource: ResourceType.CodeReviewSettings }))
    @ApiOperation({ summary: 'Set up an environment', description: 'Asks the Runtime, through the outbox, to build the environment again.' })
    requestSetup(@Req() req: UserRequest, @Param('id') id: string) {
        return this.requestSetupUseCase.execute({ user: req.user, environmentId: id });
    }

    @Post(':id/template/retry')
    @HttpCode(202)
    @CheckPolicies(checkPermissions({ action: Action.Update, resource: ResourceType.CodeReviewSettings }))
    @ApiOperation({ summary: 'Try the environment template again', description: 'Asks the Runtime, through the outbox, to build again a template it stopped rebuilding after repeated failures.' })
    retryTemplate(@Req() req: UserRequest, @Param('id') id: string) {
        return this.retryTemplateUseCase.execute({ user: req.user, environmentId: id });
    }

    @Patch(':id/settings')
    @CheckPolicies(checkPermissions({ action: Action.Manage, resource: ResourceType.RuntimeEnvironment }))
    @ApiOperation({
        summary: 'Update environment settings',
        description: "The diagnostic hold (a failed default-branch setup kept alive until its hard TTL, never a PR), the machine size (a preset, null for the cell's default), what a PR from a fork does (skip, require_approval, run) and the warm pool size (up to the plan's ceiling, null for its default). The e2e suite: suiteCi (enable automatic checks on suiteCiEvents, defaulting to open, reopen, ready and push; null follows the deployment's default) and suiteSelection (run only the specs the change reaches; the Runtime applies it).",
    })
    updateEnvironmentSettings(@Req() req: UserRequest, @Param('id') id: string, @Body() body: UpdateEnvironmentSettingsDto) {
        // Only the fields sent: an absent field is left as it is, a null pool size is the plan's default.
        // The validated DTO carries every declared field, undefined when not sent: those are absent.
        const fields = Object.fromEntries((['name', 'diagnosticHold', 'machineSize', 'forkPullRequests', 'poolSize', 'poolPolicy', 'previewSecrets', 'suiteCi', 'suiteCiEvents', 'suiteCiPolicy', 'suiteSelection', 'scope'] as const).filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
        return this.updateEnvironmentSettingsUseCase.execute({ user: req.user, environmentId: id, body: fields });
    }

    @Get(':id/suite')
    @AppliesConnectionScope()
    @CheckPolicies(checkPermissions({ action: Action.Read, resource: ResourceType.RuntimeEnvironment }))
    @ApiOperation({ summary: "Get an environment's e2e suite", description: "Settings, e2e suite: what the recipe declares (read-only here: the gate and the shard ceiling are edited in .kodus/workspace.yaml), the last baseline, whether spec selection is on or paused by the shadow check, and whether the suite runs on every push." })
    getEnvironmentSuite(@Req() req: UserRequest, @Param('id') id: string) {
        return this.environmentSuiteUseCase.execute({ user: req.user, environmentId: id });
    }

    @Post(':id/suite/benchmarks')
    @HttpCode(202)
    @CheckPolicies(checkPermissions({ action: Action.Manage, resource: ResourceType.RuntimeEnvironment }))
    @ApiOperation({ summary: 'Measure CI on a pinned PR head without publishing a check' })
    startSuiteBenchmark(@Req() req: UserRequest, @Param('id') id: string, @Body() body: SuiteBenchmarkDto) {
        return this.suiteBenchmark.start({ user: req.user, environmentId: id, body });
    }

    @Get(':id/suite/benchmarks/:suiteRunId')
    @CheckPolicies(checkPermissions({ action: Action.Manage, resource: ResourceType.RuntimeEnvironment }))
    @ApiOperation({ summary: 'Read the private CI measurement for this environment' })
    getSuiteBenchmark(@Req() req: UserRequest, @Param('id') id: string, @Param('suiteRunId') suiteRunId: string) {
        return this.suiteBenchmark.result({ user: req.user, environmentId: id, suiteRunId });
    }

    @Post(':id/suite/selection/resume')
    @HttpCode(202)
    @CheckPolicies(checkPermissions({ action: Action.Manage, resource: ResourceType.RuntimeEnvironment }))
    @ApiOperation({ summary: 'Resume spec selection', description: 'Asks the Runtime, through the outbox, to turn spec selection on again after the shadow check paused it. The Runtime owns that state; nothing is written to it from here.' })
    resumeSuiteSelection(@Req() req: UserRequest, @Param('id') id: string) {
        return this.resumeSuiteSelectionUseCase.execute({ user: req.user, environmentId: id });
    }

    @Post(':id/simulate')
    @HttpCode(202)
    @CheckPolicies(checkPermissions({ action: Action.Update, resource: ResourceType.CodeReviewSettings }))
    @ApiOperation({ summary: 'Simulate on past pull requests', description: 'Select prNumber or one to five unique prNumbers. Batch Runs are enqueued atomically; nothing is posted on the PRs.' })
    simulateRun(@Req() req: UserRequest, @Param('id') id: string, @Body() body: SimulateRunDto) {
        return this.simulateRunUseCase.execute({ user: req.user, environmentId: id, body });
    }

    @Get(':id/repositories')
    @AppliesConnectionScope()
    @CheckPolicies(checkPermissions({ action: Action.Read, resource: ResourceType.RuntimeEnvironment }))
    @ApiOperation({ summary: "List an environment's repositories", description: 'The primary first, then the members by alias (also in GET :id as `repositories`).' })
    listRepositories(@Req() req: UserRequest, @Param('id') id: string) {
        return this.repositoriesUseCase.list({ user: req.user, environmentId: id });
    }

    @Post(':id/repositories')
    @HttpCode(202)
    @CheckPolicies(checkPermissions({ action: Action.Manage, resource: ResourceType.RuntimeEnvironment }))
    @ApiOperation({
        summary: 'Add a repository to an environment',
        description: 'A connected repository boots beside the primary (ws/<alias>) and asks for a setup; Runs use the last good setup until it passes. Adding the same one again changes nothing. 409 on an alias taken or the primary itself.',
    })
    addRepository(@Req() req: UserRequest, @Param('id') id: string, @Body() body: AddEnvironmentRepositoryDto) {
        const fields = Object.fromEntries((['repositoryId', 'alias', 'triggers', 'pairBranches'] as const).filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
        return this.repositoriesUseCase.add({ user: req.user, environmentId: id, body: fields });
    }

    @Patch(':id/repositories/:repositoryId')
    @CheckPolicies(checkPermissions({ action: Action.Manage, resource: ResourceType.RuntimeEnvironment }))
    @ApiOperation({ summary: "Change an environment's repository", description: 'Triggers, pair branches and alias; a new alias asks for a setup. 409 on an alias taken.' })
    updateRepository(@Req() req: UserRequest, @Param('id') id: string, @Param('repositoryId') repositoryId: string, @Body() body: UpdateEnvironmentRepositoryDto) {
        const fields = Object.fromEntries((['alias', 'triggers', 'pairBranches'] as const).filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
        return this.repositoriesUseCase.update({ user: req.user, environmentId: id, repositoryId, body: fields });
    }

    @Delete(':id/repositories/:repositoryId')
    @HttpCode(202)
    @CheckPolicies(checkPermissions({ action: Action.Manage, resource: ResourceType.RuntimeEnvironment }))
    @ApiOperation({ summary: 'Remove a repository from an environment', description: 'Members only (409 for the primary); asks for a setup without it.' })
    removeRepository(@Req() req: UserRequest, @Param('id') id: string, @Param('repositoryId') repositoryId: string) {
        return this.repositoriesUseCase.remove({ user: req.user, environmentId: id, repositoryId });
    }

    @Get(':id/suite/flows')
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.RuntimeEnvironment,
        }),
    )
    listProofFlows(
        @Req() req: UserRequest,
        @Param('id') id: string,
        @Query() query: Record<string, unknown>,
    ) {
        return this.catalog.list(req.user, id, 'flows', query);
    }
    @Get(':id/suite/specs')
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.RuntimeEnvironment,
        }),
    )
    listSuiteSpecs(
        @Req() req: UserRequest,
        @Param('id') id: string,
        @Query() query: Record<string, unknown>,
    ) {
        return this.catalog.list(req.user, id, 'specs', query);
    }
    @Get(':id/suite/specs/events')
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.RuntimeEnvironment,
        }),
    )
    listSuiteSpecEvents(
        @Req() req: UserRequest,
        @Param('id') id: string,
        @Query() query: Record<string, unknown>,
    ) {
        return this.catalog.list(req.user, id, 'events', query);
    }
    @Get(':id/suite/runs')
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.RuntimeEnvironment,
        }),
    )
    listSuiteRuns(
        @Req() req: UserRequest,
        @Param('id') id: string,
        @Query() query: Record<string, unknown>,
    ) {
        return this.catalog.list(req.user, id, 'runs', query);
    }
    @Post(':id/suite/flows/sync')
    @HttpCode(202)
    @CheckPolicies(
        checkPermissions({
            action: Action.Manage,
            resource: ResourceType.RuntimeEnvironment,
        }),
    )
    syncProofFlows(@Req() req: UserRequest, @Param('id') id: string) {
        return this.catalog.sync(req.user, id);
    }

    @Post(':id/suite/flows')
    @HttpCode(202)
    @CheckPolicies(
        checkPermissions({
            action: Action.Manage,
            resource: ResourceType.RuntimeEnvironment,
        }),
    )
    createProofFlow(
        @Req() req: UserRequest,
        @Param('id') id: string,
        @Body() body: CreateFlowDto,
    ) {
        return this.catalog.change(req.user, id, 'create', { ...body });
    }
    @Patch(':id/suite/flows/:flowId')
    @HttpCode(202)
    @CheckPolicies(
        checkPermissions({
            action: Action.Manage,
            resource: ResourceType.RuntimeEnvironment,
        }),
    )
    updateProofFlow(
        @Req() req: UserRequest,
        @Param('id') id: string,
        @Body() body: UpdateFlowDto,
        @Param('flowId') flowId: string,
    ) {
        return this.catalog.change(req.user, id, 'update', { ...body }, flowId);
    }
    @Delete(':id/suite/flows/:flowId')
    @HttpCode(202)
    @CheckPolicies(
        checkPermissions({
            action: Action.Manage,
            resource: ResourceType.RuntimeEnvironment,
        }),
    )
    deleteProofFlow(
        @Req() req: UserRequest,
        @Param('id') id: string,
        @Body() body: VersionedFlowDto,
        @Param('flowId') flowId: string,
    ) {
        return this.catalog.change(req.user, id, 'delete', { ...body }, flowId);
    }
    @Put(':id/suite/flows/:flowId/specs')
    @HttpCode(202)
    @CheckPolicies(
        checkPermissions({
            action: Action.Manage,
            resource: ResourceType.RuntimeEnvironment,
        }),
    )
    setProofFlowSpecs(
        @Req() req: UserRequest,
        @Param('id') id: string,
        @Body() body: SetFlowSpecsDto,
        @Param('flowId') flowId: string,
    ) {
        return this.catalog.change(
            req.user,
            id,
            'members',
            { ...body },
            flowId,
        );
    }
    @Post(':id/suite/specs/quarantine')
    @HttpCode(202)
    @CheckPolicies(
        checkPermissions({
            action: Action.Manage,
            resource: ResourceType.RuntimeEnvironment,
        }),
    )
    toggleSuiteQuarantine(
        @Req() req: UserRequest,
        @Param('id') id: string,
        @Body() body: ToggleSuiteSpecDto,
    ) {
        return this.catalog.change(req.user, id, 'toggle', { ...body });
    }
    @Get(':id/suite/quarantine-policy')
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.RuntimeEnvironment,
}),
    )
    getSuiteQuarantinePolicy(@Req() req: UserRequest, @Param('id') id: string) {
        return this.catalog.list(req.user, id, 'policy', {});
}
    @Put(':id/suite/quarantine-policy')
    @HttpCode(202)
    @CheckPolicies(
        checkPermissions({
            action: Action.Manage,
            resource: ResourceType.RuntimeEnvironment,
        }),
    )
    setSuiteQuarantinePolicy(
        @Req() req: UserRequest,
        @Param('id') id: string,
        @Body() body: SetSuiteQuarantinePolicyDto,
    ) {
        return this.catalog.change(req.user, id, 'quarantinePolicy', {
            ...body,
        });
    }
    @Post(':id/suite/tests/quarantine')
    @HttpCode(202)
    @CheckPolicies(
        checkPermissions({
            action: Action.Manage,
            resource: ResourceType.RuntimeEnvironment,
        }),
    )
    toggleSuiteTestQuarantine(
        @Req() req: UserRequest,
        @Param('id') id: string,
        @Body() body: ToggleSuiteTestDto,
    ) {
        return this.catalog.change(req.user, id, 'toggleTest', { ...body });
    }
    @Put(':id/suite/tests/policy')
    @HttpCode(202)
    @CheckPolicies(
        checkPermissions({
            action: Action.Manage,
            resource: ResourceType.RuntimeEnvironment,
        }),
    )
    setSuiteTestPolicy(
        @Req() req: UserRequest,
        @Param('id') id: string,
        @Body() body: SetSuiteTestPolicyDto,
    ) {
        return this.catalog.change(req.user, id, 'testPolicy', { ...body });
    }
}
