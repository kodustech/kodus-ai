import { AdvisoryMonitor } from '@libs/security-scan/application/advisory-monitor';
import { CloudConnections } from '@libs/security-scan/application/cloud-connections';
import { AcceptedRisks } from '@libs/security-scan/application/accepted-risks';
import { ScanIssueDecisions } from '@libs/issues/application/scan-issue-decisions';
import { ThreatModels } from '@libs/security-scan/application/threat-models';
import { isCloudTargetId } from '@libs/security-scan/domain/cloud-target';
import {
    ANALYSES,
    type Analysis,
} from '@libs/security-scan/domain/scan-analyses';
import {
    BadRequestException,
    Body,
    Controller,
    Delete,
    ForbiddenException,
    Get,
    Inject,
    Param,
    Patch,
    Post,
    Put,
    Query,
    UseGuards,
} from '@nestjs/common';
import { REQUEST } from '@nestjs/core';
import {
    ApiBearerAuth,
    ApiOperation,
    ApiProperty,
    ApiPropertyOptional,
    ApiTags,
} from '@nestjs/swagger';
import {
    IsBoolean,
    IsObject,
    IsIn,
    IsNotEmpty,
    IsNumber,
    IsOptional,
    IsPositive,
    IsString,
    Matches,
    ArrayMaxSize,
    IsArray,
    ArrayNotEmpty,
    ArrayUnique,
    ValidateIf,
} from 'class-validator';
import { Type } from 'class-transformer';

import { UserRequest } from '@libs/core/infrastructure/config/types/http/user-request.type';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import {
    AppliesConnectionScope,
    CheckPolicies,
    PolicyGuard,
} from '@libs/identity/infrastructure/adapters/services/permissions/policy.guard';
import { checkPermissions } from '@libs/identity/infrastructure/adapters/services/permissions/policy.handlers';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';
import { StartSecurityScanUseCase } from '@libs/security-scan/application/start-security-scan.use-case';
import {
    GetSecurityScansUseCase,
    scanReadParts,
} from '@libs/security-scan/application/get-security-scans.use-case';
import { CancelSecurityScanUseCase } from '@libs/security-scan/application/cancel-security-scan.use-case';
import {
    DEEP_SCAN_NOT_ENABLED_MESSAGE,
    DeepScanGate,
} from '@libs/security-scan/application/deep-scan.gate';
import { SecurityScanSchedulesUseCase } from '@libs/security-scan/application/security-scan-schedules.use-case';

import { ApiStandardResponses } from '../docs/api-standard-responses.decorator';
import { TenantScopeGuard } from '../guards/tenant-scope.guard';

export class StartSecurityScanDto {
    @ApiProperty()
    @IsString()
    teamId: string;

    @ApiPropertyOptional({
        description:
            "The repository's id on the git provider. Left out, a scan of Cloud alone reads the team's cloud accounts, for who manages its cloud connections.",
    })
    // Only left out, never null or empty: either names no repository.
    @ValidateIf((body) => body.repositoryId !== undefined)
    @IsString()
    @IsNotEmpty()
    repositoryId?: string;

    @ApiPropertyOptional({
        description:
            'Spend limit for this scan, in USD. Without a limit the scan covers the whole repository.',
    })
    @IsOptional()
    @Type(() => Number)
    @IsNumber()
    @IsPositive()
    maxUsd?: number;

    @ApiPropertyOptional({
        description:
            'Spend limit in tokens (input + output), for a model without a known price.',
    })
    @IsOptional()
    @Type(() => Number)
    @IsNumber()
    @IsPositive()
    maxTokens?: number;

    @ApiPropertyOptional({
        enum: ['incremental', 'full'],
        description:
            'incremental (default): read only what changed since earlier scans concluded, or was never read. full: read the whole repository again.',
    })
    @IsOptional()
    @IsIn(['incremental', 'full'])
    mode?: 'incremental' | 'full';

    @ApiPropertyOptional({
        description:
            "A model of the organization's AI providers (its id) to run this scan on. Defaults to the Deep scan routing.",
    })
    @IsOptional()
    @IsString()
    modelId?: string;

    @ApiPropertyOptional({
        description:
            "Let the code auditors read the repository's configured linked repositories, the other side of its boundaries.",
    })
    @IsOptional()
    @IsBoolean()
    includeLinkedRepositories?: boolean;
    @IsOptional()
    @Matches(/^(?:[a-zA-Z0-9_-]{0,48}|c_[a-f0-9]{32}(?:,c_[a-f0-9]{32}){1,2})$/)
    contextProfile?: string;
    @IsOptional()
    @IsArray()
    @ArrayNotEmpty()
    @ArrayUnique()
    @IsIn(ANALYSES, { each: true })
    analyses?: Analysis[];

    @ApiPropertyOptional({
        description: 'Optional guidance for the final scan report.',
    })
    @IsOptional()
    @IsString()
    @Matches(/^[\s\S]{0,2000}$/, {
        message: 'Custom instructions must fit within 2,000 characters.',
    })
    customInstructions?: string;

    @ApiPropertyOptional({
        type: [String],
        maxItems: 3,
        description:
            'Business policies to compare with recorded evidence. Send [] to clear a schedule.',
    })
    @IsOptional()
    @IsArray()
    @ArrayMaxSize(3)
    @ArrayUnique((p: unknown) =>
        typeof p === 'string' ? p.trim().toLowerCase() : p,
    )
    @IsString({ each: true })
    @Matches(/^(?=.*\S)[^\r\n]{1,400}$/, {
        each: true,
        message:
            'Each policy must be a single nonblank line of at most 400 characters.',
    })
    businessPolicies?: string[];
}

export class SaveSecurityScanScheduleDto {
    @ApiProperty()
    @IsString()
    teamId: string;

    @ApiPropertyOptional({
        description:
            "The repository's id on the git provider. Left out, a scan of Cloud alone reads the team's cloud accounts, for who manages its cloud connections.",
    })
    // Only left out, never null or empty: either names no repository.
    @ValidateIf((body) => body.repositoryId !== undefined)
    @IsString()
    @IsNotEmpty()
    repositoryId?: string;

    @ApiProperty({ enum: ['daily', 'weekly'] })
    @IsIn(['daily', 'weekly'])
    cadence: 'daily' | 'weekly';

    @ApiPropertyOptional({
        description:
            'The schedule repeats a scan just started: a new weekly one first runs a week from now, not the next night.',
    })
    @IsOptional()
    @IsBoolean()
    afterScan?: boolean;

    @ApiPropertyOptional({ description: 'Spend limit for each run, in USD.' })
    @IsOptional()
    @Type(() => Number)
    @IsNumber()
    @IsPositive()
    maxUsd?: number;

    @ApiPropertyOptional({
        description:
            'Spend limit for each run in tokens, for a model without a known price.',
    })
    @IsOptional()
    @Type(() => Number)
    @IsNumber()
    @IsPositive()
    maxTokens?: number;

    @ApiPropertyOptional({ enum: ['incremental', 'full'] })
    @IsOptional()
    @IsIn(['incremental', 'full'])
    mode?: 'incremental' | 'full';

    @ApiPropertyOptional({
        description:
            "A model of the organization's AI providers (its id). Defaults to the Deep scan routing.",
    })
    @IsOptional()
    @IsString()
    modelId?: string;

    @ApiPropertyOptional({
        description:
            "Let the code auditors read the repository's configured linked repositories, the other side of its boundaries.",
    })
    @IsOptional()
    @IsBoolean()
    includeLinkedRepositories?: boolean;
    @IsOptional()
    @Matches(/^(?:[a-zA-Z0-9_-]{0,48}|c_[a-f0-9]{32}(?:,c_[a-f0-9]{32}){1,2})$/)
    contextProfile?: string;
    @IsOptional()
    @IsArray()
    @ArrayNotEmpty()
    @ArrayUnique()
    @IsIn(ANALYSES, { each: true })
    analyses?: Analysis[];

    @ApiPropertyOptional({
        description: 'Optional guidance for the final scan report.',
    })
    @IsOptional()
    @IsString()
    @Matches(/^[\s\S]{0,2000}$/, {
        message: 'Custom instructions must fit within 2,000 characters.',
    })
    customInstructions?: string;

    @ApiPropertyOptional({
        type: [String],
        maxItems: 3,
        description:
            'Business policies to compare with recorded evidence. Send [] to clear a schedule.',
    })
    @IsOptional()
    @IsArray()
    @ArrayMaxSize(3)
    @ArrayUnique((p: unknown) =>
        typeof p === 'string' ? p.trim().toLowerCase() : p,
    )
    @IsString({ each: true })
    @Matches(/^(?=.*\S)[^\r\n]{1,400}$/, {
        each: true,
        message:
            'Each policy must be a single nonblank line of at most 400 characters.',
    })
    businessPolicies?: string[];

    @ApiPropertyOptional({
        description:
            'false pauses the schedule without deleting it, true resumes it. Omitted, the schedule keeps its state (a new one starts enabled).',
    })
    @IsOptional()
    @IsBoolean()
    enabled?: boolean;
}

export class CloudPluginDto {
    @IsString() teamId: string;
    /** Only when a scan lists the connections it can use; Plugins manages them per team. */
    @IsOptional() @IsString() repositoryId?: string;
    @IsIn([
        'list',
        'test',
        'disconnect',
        'setup',
        'prepare',
        'update',
        'report',
        'ignore',
        'history',
    ])
    operation:
        | 'list'
        | 'test'
        | 'disconnect'
        | 'setup'
        | 'prepare'
        | 'update'
        | 'report'
        | 'ignore'
        | 'history';
    @IsOptional() @Matches(/^c_[a-f0-9]{32}$/) id?: string;
    @IsOptional() @IsString() clientId?: string;
    @IsOptional() @IsObject() config?: Record<string, unknown>;
}
export class AcceptedRiskDto {
    @IsString() teamId: string;
    @IsString() repositoryId: string;
    @IsIn(['list', 'accept', 'undo', 'history'])
    operation: 'list' | 'accept' | 'undo' | 'history';
    @IsOptional() @IsObject() config?: Record<string, unknown>;
}
export class IssueDecisionDto {
    @IsString() issueId: string;
    @IsIn(['agree', 'withdraw', 'dismiss', 'reopen', 'list'])
    operation: 'agree' | 'withdraw' | 'dismiss' | 'reopen' | 'list';
    @IsOptional() @IsString() category?: string;
    @IsOptional() @IsString() reason?: string;
    @IsOptional() @IsString() reviewOn?: string;
}
export class ThreatModelDto {
    @IsString() teamId: string;
    @IsString() repositoryId: string;
    @IsIn(['list', 'mark', 'clear'])
    operation: 'list' | 'mark' | 'clear';
    @IsOptional() @IsObject() config?: Record<string, unknown>;
}
export class MonitorAdvisoriesDto {
    @ApiProperty({
        description:
            'true checks the packages now; false stops sending them and the alerts.',
    })
    @IsBoolean()
    enabled: boolean;
}

export class PackageCheckDto {
    @ApiProperty()
    @IsString()
    teamId: string;

    @ApiProperty()
    @IsString()
    repositoryId: string;

    @ApiProperty({ enum: ['read', 'set'] })
    @IsIn(['read', 'set'])
    operation: 'read' | 'set';

    @ApiProperty({
        required: false,
        description:
            'Whether scans look its packages up on OSV.dev. false also turns the alerts off.',
    })
    @IsOptional()
    @IsBoolean()
    check?: boolean;

    @ApiProperty({
        required: false,
        description:
            'Whether they are also looked up every 15 minutes, telling you of new vulnerabilities. true also turns the check on.',
    })
    @IsOptional()
    @IsBoolean()
    alerts?: boolean;
}

export class SetScheduleEnabledDto {
    @ApiProperty()
    @IsString()
    teamId: string;

    @ApiProperty({ description: 'false pauses the schedule, true resumes it.' })
    @IsBoolean()
    enabled: boolean;
}

const REPOSITORY_ACCESS_UNCLEAR_MESSAGE =
    'Your access to this repository could not be confirmed: it is not connected, or another connected repository has the same id. Ask a workspace owner to do this.';

// Starting or scheduling a scan spends the organization's model budget. Which
// grant it takes depends on the target (a repository the caller may scan, or
// the team's cloud accounts), so ensureMayScan checks it first in each handler.
const canStartScan = checkPermissions({
    action: Action.Create,
    resource: ResourceType.SecurityScan,
});
const canScheduleScan = checkPermissions({
    action: Action.Create,
    resource: ResourceType.SecurityScan,
});

// The scans list says which repositories were scanned and what each found,
// scoped to the caller's repositories below.
const canReadScans = checkPermissions({
    action: Action.Read,
    resource: ResourceType.SecurityScan,
});

// Same grant as start: the people who can run a scan can unstick one.
// Repo assignment is checked when the scan is loaded (the id is the
// scan, not the repository).
const canCancelScan = checkPermissions({
    action: Action.Create,
    resource: ResourceType.SecurityScan,
});

@ApiTags('Security Scans')
@ApiBearerAuth('jwt')
@ApiStandardResponses()
@UseGuards(TenantScopeGuard)
@Controller('security-scans')
export class SecurityScansController {
    constructor(
        @Inject(REQUEST)
        private readonly request: UserRequest,
        private readonly startSecurityScan: StartSecurityScanUseCase,
        private readonly getSecurityScans: GetSecurityScansUseCase,
        private readonly cancelSecurityScan: CancelSecurityScanUseCase,
        private readonly authorizationService: AuthorizationService,
        private readonly deepScanGate: DeepScanGate,
        private readonly schedules: SecurityScanSchedulesUseCase,
        private readonly cloudConnections?: CloudConnections,
        private readonly advisoryMonitor?: AdvisoryMonitor,
        private readonly acceptedRisk?: AcceptedRisks,
        private readonly threatModels?: ThreatModels,
        private readonly scanDecisions?: ScanIssueDecisions,
    ) {}

    /** Who decided: recorded with the decision, never a permission. */
    private get actor() {
        return {
            userId: this.request.user?.uuid,
            email: this.request.user?.email,
        };
    }

    /** The caller's organization, once the deep scan is enabled for it. */
    private async organizationId(): Promise<string> {
        const organizationId = this.request?.user?.organization?.uuid;
        if (!organizationId) {
            throw new BadRequestException('Organization not found');
        }
        if (!(await this.deepScanGate.isEnabledFor(organizationId))) {
            throw new ForbiddenException(DEEP_SCAN_NOT_ENABLED_MESSAGE);
        }
        return organizationId;
    }

    private visibleRepositories(): Promise<string[] | null> {
        return this.authorizationService.getRepositoryScope({
            user: this.request.user,
            action: Action.Read,
            resource: ResourceType.SecurityScan,
        });
    }

    /** Cloud account findings, and what is written from them: the account check's grant. */
    private managesPlugins(): Promise<boolean> {
        return this.authorizationService.check({
            user: this.request.user,
            action: Action.Manage,
            resource: ResourceType.PluginSettings,
        });
    }

    /**
     * The right to scan this target: the repository, or the team's cloud
     * accounts when none is named, which only their managers scan.
     */
    private async ensureMayScan(teamId: string, repositoryId?: string) {
        if (
            repositoryId === undefined ||
            isCloudTargetId(repositoryId, teamId)
        ) {
            await this.authorizationService.ensure({
                user: this.request.user,
                action: Action.Manage,
                resource: ResourceType.PluginSettings,
            });
            return;
        }
        await this.ensureRepository(
            Action.Create,
            ResourceType.SecurityScan,
            repositoryId,
        );
    }

    /**
     * The right to act on one repository. A grant names a repository by its id
     * alone, which is only unique on its server: for a caller limited to some
     * repositories, an id two connected repositories share proves access to
     * neither, as in every listing.
     */
    private async ensureRepository(
        action: Action,
        resource: ResourceType,
        repositoryId: string,
    ) {
        const { user } = this.request;
        await this.authorizationService.ensure({
            user,
            action,
            resource,
            repoIds: [repositoryId],
        });
        const scope = await this.authorizationService.getRepositoryScope({
            user,
            action,
            resource,
        });
        if (scope === null) return;
        const named = await this.getSecurityScans.repositoryScope(
            await this.organizationId(),
            [repositoryId],
        );
        if (named?.length !== 1)
            throw new ForbiddenException(REPOSITORY_ACCESS_UNCLEAR_MESSAGE);
    }

    private issueRepositories() {
        return this.authorizationService.getRepositoryScope({
            user: this.request.user,
            action: Action.Read,
            resource: ResourceType.Issues,
        });
    }

    /** Terraform repositories must be the team's own: each resolves through its integration. */
    private async ensureTerraformSource(
        scope: { organizationId: string; teamId: string },
        config: unknown,
    ) {
        const iac = (config as { iac?: { repositories?: unknown } })?.iac;
        if (!Array.isArray(iac?.repositories)) return;
        for (const repository of iac.repositories.slice(0, 5)) {
            const id = (repository as { id?: unknown })?.id;
            if (typeof id !== 'string')
                throw new BadRequestException(
                    'Choose repositories for the Terraform source.',
                );
            await this.startSecurityScan.repositoryKeyOf(scope, id);
        }
    }

    @Post('cloud-connections')
    @UseGuards(PolicyGuard)
    @CheckPolicies(canReadScans)
    async cloudPlugins(@Body() body: CloudPluginDto) {
        const scope = {
            organizationId: await this.organizationId(),
            teamId: body.teamId,
        };
        // A connection is the team's cloud account. Changing one manages plugin
        // settings; listing is open to who manages them, or to who can start a
        // scan on the repository that will use it.
        if (body.repositoryId)
            await this.ensureRepository(
                Action.Create,
                ResourceType.SecurityScan,
                body.repositoryId,
            );
        if (body.operation !== 'list' || !body.repositoryId)
            await this.authorizationService.ensure({
                user: this.request.user,
                action: body.operation === 'list' ? Action.Read : Action.Manage,
                resource: ResourceType.PluginSettings,
            });
        if (body.repositoryId)
            await this.startSecurityScan.repositoryKeyOf(
                scope,
                body.repositoryId,
            );
        if (body.operation === 'list') return this.cloudConnections.list(scope);
        if (body.operation === 'prepare') {
            await this.ensureTerraformSource(scope, body.config);
            return this.cloudConnections.prepare(scope, body.config);
        }
        if (!body.id)
            throw new BadRequestException('Choose a cloud connection.');
        if (body.operation === 'update') {
            if (body.config?.discard === true)
                return this.cloudConnections.discard(scope, body.id);
            await this.ensureTerraformSource(scope, body.config);
            return this.cloudConnections.update(scope, body.id, body.config);
        }
        if (body.operation === 'setup')
            return this.cloudConnections.setup(scope, body.id);
        if (body.operation === 'test')
            return this.cloudConnections.test(scope, body.id, body.clientId);
        if (body.operation === 'disconnect')
            return this.cloudConnections.disconnect(scope, body.id);
        if (body.operation === 'report')
            return this.cloudConnections.report(scope, body.id);
        if (body.operation === 'ignore')
            return this.cloudConnections.ignore(
                scope,
                body.id,
                body.config,
                this.actor,
            );
        if (body.operation === 'history')
            return this.cloudConnections.ignoredHistory(
                scope,
                body.id,
                body.config,
            );
        throw new BadRequestException();
    }

    @Post('accepted-risks')
    @ApiOperation({
        summary: 'Accepted repository checks',
        description:
            "Repository checks the team decided not to act on, with why and a review date within the year. Listing needs read access to the repository's scans; accepting or undoing, the right to scan it.",
    })
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(canReadScans)
    async acceptedRisks(@Body() body: AcceptedRiskDto) {
        await this.ensureRepository(
            body.operation === 'list' || body.operation === 'history'
                ? Action.Read
                : Action.Create,
            ResourceType.SecurityScan,
            body.repositoryId,
        );
        if (!this.acceptedRisk) throw new BadRequestException();
        const organizationId = await this.organizationId();
        const repository = await this.startSecurityScan.repositoryKeyOf(
            { organizationId, teamId: body.teamId },
            body.repositoryId,
        );
        if (body.operation === 'list')
            return this.acceptedRisk.list(organizationId, repository);
        if (body.operation === 'history')
            return this.acceptedRisk.history(
                organizationId,
                repository,
                body.config?.key,
            );
        return this.acceptedRisk.decide(
            organizationId,
            repository,
            body.operation === 'undo'
                ? { ...(body.config ?? {}), undo: true }
                : (body.config ?? {}),
            this.actor,
        );
    }

    @Post('issue-decisions')
    @ApiOperation({
        summary: 'Agree with, dismiss or reopen a code finding',
        description:
            'A finding of a deep scan is dismissed with a category, a comment (required for an accepted risk) and an optional review date after which it reopens, or reopened. Each is kept in the decision log with who did it. Agreeing keeps the finding open and records who agreed; withdraw takes that back. History lists them. Needs the right to update issues of its repository.',
    })
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(canReadScans)
    async issueDecisions(@Body() body: IssueDecisionDto) {
        if (!this.scanDecisions) throw new BadRequestException();
        const organizationId = await this.organizationId();
        const issue = await this.scanDecisions.load(
            organizationId,
            body.issueId,
        );
        await this.ensureRepository(
            body.operation === 'list' ? Action.Read : Action.Update,
            ResourceType.Issues,
            issue.repository.id,
        );
        if (body.operation === 'list') return this.scanDecisions.history(issue);
        if (body.operation === 'agree' || body.operation === 'withdraw')
            return this.scanDecisions.agree(
                issue,
                body.operation === 'agree',
                this.actor,
            );
        if (body.operation === 'reopen')
            return this.scanDecisions.reopen(issue, this.actor);
        return this.scanDecisions.dismiss(issue, body, this.actor);
    }

    @Post('threat-model')
    @ApiOperation({
        summary: 'What Kodus understood about a repository',
        description:
            "The sensitive areas scans deduced (who can reach each one, the data it handles, why) and the team's corrections, which win and are never overwritten. Both only raise where scans look first; they never lower a severity or drop a finding. `mark` sets the team's version (`removed: true` says it is not an area); `clear` goes back to what Kodus deduced. Listing needs read access to the repository's scans; the rest, the right to scan it.",
    })
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(canReadScans)
    async threatModel(@Body() body: ThreatModelDto) {
        await this.ensureRepository(
            body.operation === 'list' ? Action.Read : Action.Create,
            ResourceType.SecurityScan,
            body.repositoryId,
        );
        if (!this.threatModels) throw new BadRequestException();
        const organizationId = await this.organizationId();
        const repository = await this.startSecurityScan.repositoryKeyOf(
            { organizationId, teamId: body.teamId },
            body.repositoryId,
        );
        if (body.operation === 'list')
            return this.threatModels.list(organizationId, repository);
        return this.threatModels.mark(
            organizationId,
            repository,
            body.operation === 'clear'
                ? { ...(body.config ?? {}), clear: true }
                : (body.config ?? {}),
            this.request.user?.email,
        );
    }

    @Post('package-check')
    @ApiOperation({
        summary: "Whether a repository's packages are checked on OSV.dev",
        description:
            "Reads or sets, for one repository, whether scans send its package names and versions to OSV.dev to find known vulnerabilities, and whether alerts repeat that between scans. Off until set. Reading needs read access to the repository's scans; setting, the right to scan it.",
    })
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(canReadScans)
    async packageCheck(@Body() body: PackageCheckDto) {
        await this.ensureRepository(
            body.operation === 'read' ? Action.Read : Action.Create,
            ResourceType.SecurityScan,
            body.repositoryId,
        );
        if (!this.advisoryMonitor) throw new BadRequestException();
        const scope = {
            organizationId: await this.organizationId(),
            teamId: body.teamId,
        };
        const target = {
            ...scope,
            repository: await this.startSecurityScan.repositoryOf(
                scope,
                body.repositoryId,
            ),
        };
        return body.operation === 'read'
            ? this.advisoryMonitor.settings(target)
            : this.advisoryMonitor.configure(target, this.request.user.uuid, {
                  check: body.check,
                  alerts: body.alerts,
              });
    }

    @Post()
    @ApiOperation({
        summary: 'Start a security scan',
        description:
            "Scans a repository's default branch for security vulnerabilities, within the given spend limit. Findings become Kody Issues.",
    })
    @UseGuards(PolicyGuard)
    @CheckPolicies(canStartScan)
    async start(@Body() body: StartSecurityScanDto) {
        // On the very repository the scan runs on: the id the use case reads.
        await this.ensureMayScan(body.teamId, body.repositoryId);
        return this.startSecurityScan.execute({
            organizationAndTeamData: {
                organizationId: await this.organizationId(),
                teamId: body.teamId,
            },
            repositoryId: body.repositoryId,
            budget: {
                ...(body.maxUsd !== undefined ? { maxUsd: body.maxUsd } : {}),
                ...(body.maxTokens !== undefined
                    ? { maxTokens: body.maxTokens }
                    : {}),
            },
            requestedBy: {
                userId: this.request.user?.uuid,
                email: this.request.user?.email,
            },
            mode: body.mode,
            modelId: body.modelId,
            includeLinkedRepositories: body.includeLinkedRepositories,
            contextProfile: body.contextProfile,
            analyses: body.analyses,
            ...(body.businessPolicies && {
                businessPolicies: body.businessPolicies,
            }),
            ...(body.customInstructions != null && {
                customInstructions: body.customInstructions,
            }),
        });
    }

    @Get()
    @ApiOperation({
        summary: 'List security scans',
        description:
            'The most recent scans of the repositories you can see. Narrow to one with repositoryId (add platform and host when two instances share the id).',
    })
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(canReadScans)
    async list(
        @Query('limit') limit?: string,
        @Query('repositoryId') repositoryId?: unknown,
        @Query('platform') platform?: unknown,
        @Query('host') host?: unknown,
    ) {
        // Text only: a query object would reach the database as an operator.
        const text = (value: unknown) =>
            typeof value === 'string' && value.trim()
                ? value.trim()
                : undefined;
        const only = text(repositoryId);
        // Only a positive whole number is a limit; anything else (blank,
        // zero, negative, not a number) keeps the default.
        const asked = Number(limit);
        return this.getSecurityScans.list(
            await this.organizationId(),
            (await this.visibleRepositories()) ?? undefined,
            Number.isInteger(asked) && asked > 0 ? asked : undefined,
            await this.issueRepositories(),
            {
                cloudAccounts: await this.managesPlugins(),
                ...(only && {
                    repository: {
                        id: only,
                        ...(text(platform) && { platform: text(platform) }),
                        ...(text(host) && { host: text(host) }),
                    },
                }),
            },
        );
    }

    @Get('model-price')
    @ApiOperation({
        summary: "How well the scan model's price is known",
        description:
            '`estimated` means Kodus does not know what your provider charges for the model, so a USD limit is approximate; `unknown` means it has no price at all.',
    })
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(canReadScans)
    async modelPrice(
        @Query('teamId') teamId?: unknown,
        @Query('modelId') modelId?: unknown,
    ) {
        if (typeof teamId !== 'string' || !teamId) {
            throw new BadRequestException('teamId is required');
        }
        return this.startSecurityScan.priceKnown(
            { organizationId: await this.organizationId(), teamId },
            typeof modelId === 'string' && modelId ? modelId : undefined,
        );
    }

    @Get('repositories')
    @ApiOperation({
        summary: 'List scanned repositories',
        description: 'Every repository you can see that a scan ever ran on.',
    })
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(canReadScans)
    async scannedRepositories() {
        return this.getSecurityScans.scannedRepositories(
            await this.organizationId(),
            (await this.visibleRepositories()) ?? undefined,
            { cloudAccounts: await this.managesPlugins() },
        );
    }

    @Get('checks')
    @ApiOperation({
        summary: 'Repository checks',
        description:
            "The deterministic checks (AI agent files, containers, images) of each repository's latest finished scan you can see, with a prompt for your own coding agent. Narrow with repository (id, name or owner/name) and keys (comma-separated issue keys). Twenty repositories answer by default: page with offset and limit (at most 50), and send envelope=1 to receive {repositories, total} instead of the plain array.",
    })
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(canReadScans)
    async checks(
        @Query('repository') repositoryParam?: unknown,
        @Query('keys') keysParam?: unknown,
        @Query('offset') offsetParam?: unknown,
        @Query('limit') limitParam?: unknown,
        @Query('envelope') envelopeParam?: unknown,
    ) {
        // A repeated query parameter arrives as an array; only a string is read.
        const repository =
            typeof repositoryParam === 'string' ? repositoryParam : undefined;
        const keys = typeof keysParam === 'string' ? keysParam : undefined;
        const whole = (v: unknown) => {
            const n = typeof v === 'string' ? Number(v) : NaN;
            return Number.isInteger(n) && n >= 0 ? n : undefined;
        };
        const filter = {
            repository: repository?.slice(0, 200).toWellFormed(),
            keys: keys
                ?.split(',')
                .map((k) => k.trim())
                .filter(Boolean)
                .slice(0, 100),
            offset: whole(offsetParam),
            limit: whole(limitParam),
        };
        const organizationId = await this.organizationId();
        const visible = (await this.visibleRepositories()) ?? undefined;
        const issues = await this.issueRepositories();
        // Old clients read an array: the envelope is opt-in.
        return envelopeParam === '1'
            ? this.getSecurityScans.checks(
                  organizationId,
                  visible,
                  issues,
                  filter,
                  true,
              )
            : this.getSecurityScans.checks(
                  organizationId,
                  visible,
                  issues,
                  filter,
              );
    }

    @Get('schedules')
    @ApiOperation({
        summary: 'List deep scan schedules',
        description:
            'The schedules of the repositories you can see: cadence, limit, mode, model, next and last run.',
    })
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(canReadScans)
    async listSchedules() {
        return this.schedules.list(
            await this.organizationId(),
            (await this.visibleRepositories()) ?? undefined,
            await this.managesPlugins(),
        );
    }

    @Put('schedules')
    @ApiOperation({
        summary: "Schedule a repository's deep scan",
        description:
            'Creates or replaces the repository schedule: daily or weekly, within a spend limit per run. Incremental by default: each run reads only what changed.',
    })
    @UseGuards(PolicyGuard)
    @CheckPolicies(canScheduleScan)
    async saveSchedule(@Body() body: SaveSecurityScanScheduleDto) {
        await this.ensureMayScan(body.teamId, body.repositoryId);
        return this.schedules.save({
            organizationAndTeamData: {
                organizationId: await this.organizationId(),
                teamId: body.teamId,
            },
            repositoryId: body.repositoryId,
            cadence: body.cadence,
            budget: {
                ...(body.maxUsd !== undefined ? { maxUsd: body.maxUsd } : {}),
                ...(body.maxTokens !== undefined
                    ? { maxTokens: body.maxTokens }
                    : {}),
            },
            mode: body.mode,
            modelId: body.modelId,
            includeLinkedRepositories: body.includeLinkedRepositories,
            contextProfile: body.contextProfile,
            analyses: body.analyses,
            ...(body.businessPolicies && {
                businessPolicies: body.businessPolicies,
            }),
            ...(body.customInstructions != null && {
                customInstructions: body.customInstructions,
            }),
            enabled: body.enabled,
            afterScan: body.afterScan,
            requestedBy: {
                userId: this.request.user?.uuid,
                email: this.request.user?.email,
            },
        });
    }

    @Patch('schedules/:repositoryId')
    @ApiOperation({
        summary: "Pause or resume a repository's deep scan schedule",
        description:
            'Changes only whether it runs. Resumed, it runs at its next time from now.',
    })
    @UseGuards(PolicyGuard)
    @CheckPolicies(canScheduleScan)
    async setScheduleEnabled(
        @Param('repositoryId') repositoryId: string,
        @Body() body: SetScheduleEnabledDto,
    ) {
        await this.ensureMayScan(body.teamId, repositoryId);
        return this.schedules.setEnabled(
            {
                organizationId: await this.organizationId(),
                teamId: body.teamId,
            },
            repositoryId,
            body.enabled,
        );
    }

    @Delete('schedules/:repositoryId')
    @ApiOperation({
        summary: "Remove a repository's deep scan schedule",
    })
    @UseGuards(PolicyGuard)
    @CheckPolicies(canScheduleScan)
    async removeSchedule(
        @Param('repositoryId') repositoryId: string,
        @Query('teamId') teamId: string,
    ) {
        if (!teamId) {
            throw new BadRequestException('teamId is required');
        }
        await this.ensureMayScan(teamId, repositoryId);
        return {
            removed: await this.schedules.remove(
                { organizationId: await this.organizationId(), teamId },
                repositoryId,
            ),
        };
    }

    @Post(':id/advisories')
    @ApiOperation({
        summary:
            "Check a finished scan's packages now, or stop checking the repository",
    })
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(canCancelScan)
    async advisories(
        @Param('id') id: string,
        @Body() body: MonitorAdvisoriesDto,
    ) {
        const organizationId = await this.organizationId();
        const scan = await this.getSecurityScans.get(
            organizationId,
            id,
            (await this.visibleRepositories()) ?? undefined,
            await this.issueRepositories(),
        );
        const writable = await this.authorizationService.getRepositoryScope({
            user: this.request.user,
            action: Action.Create,
            resource: ResourceType.SecurityScan,
        });
        if (writable !== null)
            await this.getSecurityScans.get(organizationId, id, writable);
        const { uuid } = this.request.user;
        if (body.enabled) return this.advisoryMonitor!.checkNow(scan, uuid);
        await this.advisoryMonitor!.configure(scan, uuid, { check: false });
        return this.advisoryMonitor!.status(scan);
    }

    @Post(':id/cancel')
    @ApiOperation({
        summary: 'Cancel a security scan',
        description:
            'Stops a queued or running scan so another can start on the same repository.',
    })
    @UseGuards(PolicyGuard)
    @CheckPolicies(canCancelScan)
    async cancel(@Param('id') id: string) {
        const organizationId = await this.organizationId();
        // Loaded within the repositories the caller may scan: one outside
        // them is not found, as on GET /:id.
        const writeRepos = await this.authorizationService.getRepositoryScope({
            user: this.request.user,
            action: Action.Create,
            resource: ResourceType.SecurityScan,
        });
        await this.getSecurityScans.get(
            organizationId,
            id,
            writeRepos ?? undefined,
            [],
            { cloudAccounts: await this.managesPlugins() },
        );
        const cancelled = await this.cancelSecurityScan.execute({
            organizationId,
            scanId: id,
        });
        // A mutation response must not reveal joint evidence under a write grant.
        const {
            applicationReport: _applicationReport,
            contractReport: _contractReport,
            dataManifest: _dataManifest,
            ...record
        } = cancelled;
        return record;
    }

    @Get(':id')
    @ApiOperation({
        summary: 'Get a security scan',
        description:
            'Status, spend, coverage and outcome of one scan. Send parts=report to leave out the per-unit work state and the data manifest.',
    })
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(canReadScans)
    async get(@Param('id') id: string, @Query('parts') partsParam?: unknown) {
        const read =
            scanReadParts(partsParam) === 'report'
                ? this.getSecurityScans.getReport.bind(this.getSecurityScans)
                : this.getSecurityScans.get.bind(this.getSecurityScans);
        const scan = await read(
            await this.organizationId(),
            id,
            (await this.visibleRepositories()) ?? undefined,
            await this.issueRepositories(),
            { cloudAccounts: await this.managesPlugins() },
        );
        if (
            scan.applicationReport &&
            scan.analyses?.includes('supply') &&
            this.advisoryMonitor
        )
            return {
                ...scan,
                applicationReport: {
                    ...scan.applicationReport,
                    monitoring: await this.advisoryMonitor.status(scan),
                },
            };
        return scan;
    }
}
