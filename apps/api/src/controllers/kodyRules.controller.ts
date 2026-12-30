import { UserRequest } from '@libs/core/infrastructure/config/types/http/user-request.type';
import { AddLibraryKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/add-library-kody-rules.use-case';
import { ApplyPendingKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/apply-pending-kody-rules.use-case';
import { GetPendingKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/get-pending-kody-rules.use-case';
import { ChangeStatusKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/change-status-kody-rules.use-case';
import { CheckSyncStatusUseCase } from '@libs/kodyRules/application/use-cases/check-sync-status.use-case';
import { ListPastReviewersUseCase } from '@libs/kodyRules/application/use-cases/list-past-reviewers.use-case';
import { ConvertPendingUpdatesToNewUseCase } from '@libs/kodyRules/application/use-cases/convert-pending-updates-to-new.use-case';
import { CreateOrUpdateKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/create-or-update.use-case';
import { DeleteRuleInOrganizationByIdKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/delete-rule-in-organization-by-id.use-case';
import { FastSyncIdeRulesUseCase } from '@libs/kodyRules/application/use-cases/fast-sync-ide-rules.use-case';
import { FindByOrganizationIdKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/find-by-organization-id.use-case';
import { FindLibraryKodyRulesBucketsUseCase } from '@libs/kodyRules/application/use-cases/find-library-kody-rules-buckets.use-case';
import { FindLibraryKodyRulesWithFeedbackUseCase } from '@libs/kodyRules/application/use-cases/find-library-kody-rules-with-feedback.use-case';
import { FindLibraryKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/find-library-kody-rules.use-case';
import { FindRecommendedKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/find-recommended-kody-rules.use-case';
import { CountRulesByRepositoryUseCase } from '@libs/kodyRules/application/use-cases/count-rules-by-repository.use-case';
import { GetAutoPauseHistoryUseCase } from '@libs/kodyRules/application/use-cases/get-auto-pause-history.use-case';
import { FindRulesInOrganizationByRuleFilterKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/find-rules-in-organization-by-filter.use-case';
import { GetKodyRulesIndexUseCase } from '@libs/kodyRules/application/use-cases/get-kody-rules-index.use-case';
import { FindSuggestionsByRuleUseCase } from '@libs/kodyRules/application/use-cases/find-suggestions-by-rule.use-case';
import { GenerateKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/generate-kody-rules.use-case';
import { GetInheritedRulesKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/get-inherited-kody-rules.use-case';
import { GetRulesLimitStatusUseCase } from '@libs/kodyRules/application/use-cases/get-rules-limit-status.use-case';
import { ListAgentInstructionFilesUseCase } from '@libs/kodyRules/application/use-cases/list-agent-instruction-files.use-case';
import { ManageImportedKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/manage-imported-kody-rules.use-case';
import { ResyncRulesFromIdeUseCase } from '@libs/kodyRules/application/use-cases/resync-rules-from-ide.use-case';
import { SyncSelectedRepositoriesKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/sync-selected-repositories.use-case';
import { GetGlobalRulesSourceRepositoriesUseCase } from '@libs/kodyRules/application/use-cases/get-global-rules-source-repositories.use-case';
import { UpdateGlobalRulesSourceRepositoriesUseCase } from '@libs/kodyRules/application/use-cases/update-global-rules-source-repositories.use-case';
import { ResyncGlobalRulesUseCase } from '@libs/kodyRules/application/use-cases/resync-global-rules.use-case';
import { GetGlobalRulesImportStatusUseCase } from '@libs/kodyRules/application/use-cases/get-global-rules-import-status.use-case';
import { GlobalRulesSourceRepository } from '@libs/kodyRules/domain/interfaces/global-rules-source.interface';

import { CacheService } from '@libs/core/cache/cache.service';
import { CreateKodyRuleDto } from '@libs/ee/kodyRules/dtos/create-kody-rule.dto';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import { Public } from '@libs/identity/infrastructure/adapters/services/auth/public.decorator';
import {
    AppliesConnectionScope,
    CheckPolicies,
    PolicyGuard,
} from '@libs/identity/infrastructure/adapters/services/permissions/policy.guard';
import {
    checkPermissions,
    checkRepoPermissions,
    checkWorkspacePermissions,
} from '@libs/identity/infrastructure/adapters/services/permissions/policy.handlers';
import {
    IKodyRule,
    KodyRulesStatus,
    KodyRulesType,
} from '@libs/kodyRules/domain/interfaces/kodyRules.interface';
import { AddLibraryKodyRulesDto } from '@libs/kodyRules/dtos/add-library-kody-rules.dto';
import { ChangeStatusKodyRulesDTO } from '@libs/kodyRules/dtos/change-status-kody-rules.dto';
import { ManageImportedKodyRulesDto } from '@libs/kodyRules/dtos/manage-imported-kody-rules.dto';
import { RuleIdsDto } from '@libs/kodyRules/dtos/rule-ids.dto';
import {
    Body,
    Controller,
    Delete,
    Get,
    Inject,
    Post,
    Query,
    ForbiddenException,
    UnauthorizedException,
    UseGuards,
} from '@nestjs/common';
import { KodyRulesTenantGuard } from '../guards/kody-rules-tenant.guard';
import { REQUEST } from '@nestjs/core';
import {
    ApiBearerAuth,
    ApiCreatedResponse,
    ApiNoContentResponse,
    ApiOkResponse,
    ApiOperation,
    ApiQuery,
    ApiTags,
} from '@nestjs/swagger';
import { ApiStandardResponses } from '../docs/api-standard-responses.decorator';
import {
    ApiArrayResponseDto,
    ApiBooleanResponseDto,
    ApiObjectResponseDto,
} from '../dtos/api-response.dto';
import { FindLibraryKodyRulesDto } from '../dtos/find-library-kody-rules.dto';
import { FindRecommendedKodyRulesDto } from '../dtos/find-recommended-kody-rules.dto';
import { FindSuggestionsByRuleDto } from '../dtos/find-suggestions-by-rule.dto';
import { GetAutoPauseHistoryDto } from '../dtos/get-auto-pause-history.dto';
import { GenerateKodyRulesDTO } from '../dtos/generate-kody-rules.dto';
import {
    KodyRuleResponseDto,
    KodyRulesArrayResponseDto,
    KodyRulesPendingResponseDto,
    KodyRulesBucketsResponseDto,
    KodyRulesFastSyncResponseDto,
    KodyRulesFindByOrgResponseDto,
    KodyRulesInheritedResponseDto,
    KodyRulesLibraryResponseDto,
    KodyRulesLimitResponseDto,
    KodyRulesSyncStatusResponseDto,
} from '../dtos/kody-rules-response.dto';
import { TenantScopeGuard } from '../guards/tenant-scope.guard';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';
import { ConnectionAccessService } from '@libs/identity/infrastructure/adapters/services/permissions/connection-access.service';

@ApiTags('Kody Rules')
@ApiStandardResponses()
@UseGuards(TenantScopeGuard)
@Controller('kody-rules')
export class KodyRulesController {
    constructor(
        private readonly createOrUpdateKodyRulesUseCase: CreateOrUpdateKodyRulesUseCase,
        private readonly findByOrganizationIdKodyRulesUseCase: FindByOrganizationIdKodyRulesUseCase,
        private readonly findRulesInOrganizationByRuleFilterKodyRulesUseCase: FindRulesInOrganizationByRuleFilterKodyRulesUseCase,
        private readonly getKodyRulesIndexUseCase: GetKodyRulesIndexUseCase,
        private readonly deleteRuleInOrganizationByIdKodyRulesUseCase: DeleteRuleInOrganizationByIdKodyRulesUseCase,
        private readonly findLibraryKodyRulesUseCase: FindLibraryKodyRulesUseCase,
        private readonly findLibraryKodyRulesWithFeedbackUseCase: FindLibraryKodyRulesWithFeedbackUseCase,
        private readonly findLibraryKodyRulesBucketsUseCase: FindLibraryKodyRulesBucketsUseCase,
        private readonly findRecommendedKodyRulesUseCase: FindRecommendedKodyRulesUseCase,
        private readonly addLibraryKodyRulesUseCase: AddLibraryKodyRulesUseCase,
        private readonly generateKodyRulesUseCase: GenerateKodyRulesUseCase,
        private readonly applyPendingKodyRulesUseCase: ApplyPendingKodyRulesUseCase,
        private readonly getPendingKodyRulesUseCase: GetPendingKodyRulesUseCase,
        private readonly changeStatusKodyRulesUseCase: ChangeStatusKodyRulesUseCase,
        private readonly checkSyncStatusUseCase: CheckSyncStatusUseCase,
        private readonly listPastReviewersUseCase: ListPastReviewersUseCase,
        private readonly cacheService: CacheService,
        private readonly syncSelectedReposKodyRulesUseCase: SyncSelectedRepositoriesKodyRulesUseCase,
        private readonly getGlobalRulesSourceRepositoriesUseCase: GetGlobalRulesSourceRepositoriesUseCase,
        private readonly updateGlobalRulesSourceRepositoriesUseCase: UpdateGlobalRulesSourceRepositoriesUseCase,
        private readonly resyncGlobalRulesUseCase: ResyncGlobalRulesUseCase,
        private readonly getGlobalRulesImportStatusUseCase: GetGlobalRulesImportStatusUseCase,
        private readonly getInheritedRulesKodyRulesUseCase: GetInheritedRulesKodyRulesUseCase,
        private readonly getRulesLimitStatusUseCase: GetRulesLimitStatusUseCase,
        private readonly findSuggestionsByRuleUseCase: FindSuggestionsByRuleUseCase,
        private readonly resyncRulesFromIdeUseCase: ResyncRulesFromIdeUseCase,
        private readonly fastSyncIdeRulesUseCase: FastSyncIdeRulesUseCase,
        private readonly listAgentInstructionFilesUseCase: ListAgentInstructionFilesUseCase,
        private readonly convertPendingUpdatesToNewUseCase: ConvertPendingUpdatesToNewUseCase,
        private readonly manageImportedKodyRulesUseCase: ManageImportedKodyRulesUseCase,
        private readonly countRulesByRepositoryUseCase: CountRulesByRepositoryUseCase,
        private readonly getAutoPauseHistoryUseCase: GetAutoPauseHistoryUseCase,
        @Inject(REQUEST)
        private readonly request: UserRequest,

        private readonly authorizationService: AuthorizationService,
        private readonly connectionAccess: ConnectionAccessService,
    ) {}

    /**
     * Type-level policies only say "may touch Kody Rules". A single
     * `repositoryId` is checked by KodyRulesTenantGuard; a list of them is
     * checked here. `global` is the org-level scope every member already
     * reads.
     */
    private async ensureRepositoryAccess(
        action: Action,
        repositoryIds: Array<string | undefined>,
    ): Promise<void> {
        const repoIds = repositoryIds.filter(
            (id): id is string => !!id && id !== 'global',
        );
        if (!repoIds.length) return;

        await this.authorizationService.ensure({
            user: this.request.user,
            action,
            resource: ResourceType.KodyRules,
            repoIds,
        });
    }

    /** The repositories a member reads, or null when every one. */
    private readableRepositories(): Promise<string[] | null> {
        return this.authorizationService.getRepositoryScope({
            user: this.request.user,
            action: Action.Read,
            resource: ResourceType.KodyRules,
        });
    }

    @ApiBearerAuth('jwt')
    @Post('/create-or-update')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Create,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Create or update rule',
        description: 'Create a new rule or update an existing one.',
    })
    @ApiCreatedResponse({ type: KodyRuleResponseDto })
    public async create(
        @Body()
        body: CreateKodyRuleDto,
    ) {
        if (!this.request.user.organization.uuid) {
            throw new Error('Organization ID not found');
        }

        return this.createOrUpdateKodyRulesUseCase.execute(
            body,
            this.request.user.organization.uuid,
            undefined,
            undefined,
            body.teamId,
            this.request.user,
        );
    }

    @ApiBearerAuth('jwt')
    @Get('/index')
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'List rule ids, titles and scopes',
        description:
            'Projected listing for pickers and search: no rule body, examples or detector. Use /find-rules-in-organization-by-filter when the full rules are needed.',
    })
    @ApiOkResponse({ type: ApiArrayResponseDto })
    public async getKodyRulesIndex() {
        const organizationId = this.request?.user?.organization?.uuid;

        if (!organizationId) {
            // A request that reached a guarded route without an organization
            // on its token is a bad request, not a server fault: a raw Error
            // surfaced as an opaque 500 and read as an outage.
            throw new UnauthorizedException(
                'Organization ID is missing from request',
            );
        }

        return this.getKodyRulesIndexUseCase.execute(
            organizationId,
            await this.connectionAccess.restrictionFor(this.request.user),
        );
    }

    @Get('/find-by-organization-id')
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'List rules by organization',
        description: 'Return all rules for the current organization.',
    })
    @ApiOkResponse({ type: KodyRulesFindByOrgResponseDto })
    public async findByOrganizationId() {
        return this.findByOrganizationIdKodyRulesUseCase.execute(
            await this.connectionAccess.restrictionFor(this.request.user),
        );
    }

    @ApiBearerAuth('jwt')
    @Get('/limits')
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Get rules limit status',
        description: 'Return the current kody rules limit usage.',
    })
    @ApiOkResponse({ type: KodyRulesLimitResponseDto })
    public async getRulesLimitStatus() {
        return this.getRulesLimitStatusUseCase.execute();
    }

    @ApiBearerAuth('jwt')
    @Get('/counts-by-repository')
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Count rules per repository/directory',
        description:
            'Returns ACTIVE+PAUSED rule counts grouped by (repositoryId, ' +
            'directoryId) for the org in a single aggregation. Drives the ' +
            'per-repository/directory count badges without fetching each ' +
            "repo's full rules array per card.",
    })
    @ApiOkResponse({ type: ApiArrayResponseDto })
    public async countRulesByRepository() {
        return this.countRulesByRepositoryUseCase.execute();
    }

    @ApiBearerAuth('jwt')
    @Get('/auto-pause-history')
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Automatic pause history',
        description:
            'Every rule Kody paused automatically in a scope, newest first, ' +
            'with whether it was resumed (when, by whom) or deleted. The ' +
            'global scope lists global rules and every repository the caller reads.',
    })
    @ApiOkResponse({ type: ApiObjectResponseDto })
    public async getAutoPauseHistory(@Query() query: GetAutoPauseHistoryDto) {
        await this.ensureRepositoryAccess(Action.Read, [query.repositoryId]);
        return this.getAutoPauseHistoryUseCase.execute({
            organizationId: this.request.user.organization.uuid,
            repositoryId: query.repositoryId,
            directoryId: query.directoryId,
            cursor: query.cursor,
            limit: query.limit,
            readableRepositories: await this.readableRepositories(),
        });
    }

    @ApiBearerAuth('jwt')
    @Get('/suggestions')
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Get suggestions by rule',
        description: 'Return suggestions for a specific rule.',
    })
    @ApiOkResponse({ type: ApiArrayResponseDto })
    public async findSuggestionsByRule(
        @Query() query: FindSuggestionsByRuleDto,
    ) {
        const [suggestions, readable] = await Promise.all([
            this.findSuggestionsByRuleUseCase.execute(query.ruleId),
            this.readableRepositories(),
        ]);
        if (readable === null) return suggestions;
        // A global rule reviews every connection's pull requests.
        const allowed = new Set(readable.map(String));
        return (suggestions ?? []).filter((suggestion) =>
            allowed.has(String(suggestion?.repositoryId)),
        );
    }

    @ApiBearerAuth('jwt')
    @Get('/find-rules-in-organization-by-filter')
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Find rules by filter',
        description: 'Return rules matching a key/value filter.',
    })
    @ApiQuery({ name: 'key', type: String, required: false })
    @ApiQuery({ name: 'value', type: String, required: false })
    @ApiQuery({ name: 'repositoryId', type: String, required: false })
    @ApiQuery({ name: 'directoryId', type: String, required: false })
    @ApiQuery({ name: 'type', enum: KodyRulesType, required: false })
    @ApiOkResponse({ type: ApiArrayResponseDto })
    public async findRulesInOrganizationByFilter(
        @Query('key')
        key?: string,
        @Query('value')
        value?: string,
        @Query('repositoryId')
        repositoryId?: string,
        @Query('directoryId')
        directoryId?: string,
        @Query('type')
        type?: KodyRulesType,
    ) {
        if (!this.request.user.organization.uuid) {
            throw new Error('Organization ID not found');
        }

        const filter: Partial<IKodyRule> = {};
        if (key && value !== undefined) {
            (filter as Record<string, unknown>)[key] = value;
        }
        if (type) {
            filter.type = type;
        }

        return this.findRulesInOrganizationByRuleFilterKodyRulesUseCase.execute(
            this.request.user.organization.uuid,
            filter,
            repositoryId,
            directoryId,
        );
    }

    @ApiBearerAuth('jwt')
    @Delete('/delete-rule-in-organization-by-id')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Delete,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Delete rule by id',
        description: 'Delete a rule in the organization by rule id.',
    })
    @ApiQuery({ name: 'ruleId', type: String, required: true })
    @ApiQuery({ name: 'teamId', type: String, required: false })
    @ApiOkResponse({ type: ApiBooleanResponseDto })
    public async deleteRuleInOrganizationById(
        @Query('ruleId')
        ruleId: string,
        @Query('teamId')
        teamId?: string,
    ) {
        return this.deleteRuleInOrganizationByIdKodyRulesUseCase.execute(
            ruleId,
            {
                source: 'web',
                teamId,
            },
            this.request.user,
        );
    }

    @Get('/find-library-kody-rules')
    @Public()
    @ApiOperation({
        summary: 'List library rules',
        description: 'Return library rules with pagination.',
    })
    @ApiOkResponse({ type: KodyRulesLibraryResponseDto })
    public async findLibraryKodyRules(@Query() query: FindLibraryKodyRulesDto) {
        return this.findLibraryKodyRulesUseCase.execute(query);
    }

    @ApiBearerAuth('jwt')
    @Get('/find-library-kody-rules-with-feedback')
    @ApiOperation({
        summary: 'List library rules with feedback',
        description: 'Return library rules with user feedback and pagination.',
    })
    @ApiOkResponse({ type: KodyRulesLibraryResponseDto })
    public async findLibraryKodyRulesWithFeedback(
        @Query() query: FindLibraryKodyRulesDto,
    ) {
        return this.findLibraryKodyRulesWithFeedbackUseCase.execute(query);
    }

    @Get('/find-library-kody-rules-buckets')
    @Public()
    @ApiOperation({
        summary: 'List library buckets',
        description: 'Return available kody rules buckets.',
    })
    @ApiOkResponse({ type: KodyRulesBucketsResponseDto })
    public async findLibraryKodyRulesBuckets() {
        return this.findLibraryKodyRulesBucketsUseCase.execute();
    }

    @ApiBearerAuth('jwt')
    @Get('/find-recommended-kody-rules')
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Find recommended rules',
        description: 'Return recommended rules for the organization.',
    })
    @ApiQuery({ name: 'limit', type: Number, required: false })
    @ApiOkResponse({ type: ApiArrayResponseDto })
    public async findRecommendedKodyRules(
        @Query() query: FindRecommendedKodyRulesDto,
    ) {
        if (!this.request.user.organization.uuid) {
            throw new Error('Organization ID not found');
        }

        const limit = query.limit || 10;
        const cacheKey = `recommended-kody-rules:${this.request.user.organization.uuid}:${limit}`;

        const cachedResult = await this.cacheService.getFromCache(cacheKey);
        if (cachedResult) {
            return cachedResult;
        }

        const result = await this.findRecommendedKodyRulesUseCase.execute(
            {
                organizationId: this.request.user.organization.uuid,
                teamId: (this.request.user as any).team?.uuid,
            },
            limit,
        );

        await this.cacheService.addToCache(cacheKey, result, 259200000);

        return result;
    }

    @ApiBearerAuth('jwt')
    @Post('/add-library-kody-rules')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Create,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Add library rules',
        description: 'Add library rules to the organization repositories.',
    })
    @ApiCreatedResponse({ type: KodyRulesArrayResponseDto })
    public async addLibraryKodyRules(@Body() body: AddLibraryKodyRulesDto) {
        return this.addLibraryKodyRulesUseCase.execute(body);
    }

    @ApiBearerAuth('jwt')
    @Post('/generate-kody-rules')
    @UseGuards(PolicyGuard, KodyRulesTenantGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Create,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Generate rules',
        description: 'Generate rules based on repository history.',
    })
    @ApiCreatedResponse({ type: KodyRulesArrayResponseDto })
    public async generateKodyRules(@Body() body: GenerateKodyRulesDTO) {
        if (!this.request.user.organization.uuid) {
            throw new Error('Organization ID not found');
        }

        // Without a list the use case generates for every repository, so a
        // repo-scoped member is narrowed to their own.
        if (body.repositoriesIds?.length) {
            await this.ensureRepositoryAccess(
                Action.Create,
                body.repositoriesIds,
            );
        } else {
            const scope = await this.authorizationService.getRepositoryScope({
                user: this.request.user,
                action: Action.Create,
                resource: ResourceType.KodyRules,
            });
            if (scope !== null) {
                // An empty list would read as "every repository" below.
                if (scope.length === 0) {
                    throw new ForbiddenException(
                        'No repository in your scope to generate rules for',
                    );
                }
                body = { ...body, repositoriesIds: scope };
            }
        }

        return this.generateKodyRulesUseCase.execute(
            body,
            this.request.user.organization.uuid,
        );
    }

    @ApiBearerAuth('jwt')
    @Post('/change-status-kody-rules')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Update,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Change rule status',
        description:
            'Pause, reactivate or reject one or more rules, leaving the rest of each rule as it is.',
    })
    @ApiCreatedResponse({ type: KodyRulesArrayResponseDto })
    public async changeStatusKodyRules(@Body() body: ChangeStatusKodyRulesDTO) {
        return this.changeStatusKodyRulesUseCase.execute(body);
    }

    @ApiBearerAuth('jwt')
    @Post('/pending/apply')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Update,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Apply pending rules',
        description: 'Approve one or more pending rules/memories.',
    })
    @ApiCreatedResponse({ type: KodyRulesArrayResponseDto })
    public async applyPendingKodyRules(@Body() body: RuleIdsDto) {
        return this.applyPendingKodyRulesUseCase.execute(body);
    }

    @ApiBearerAuth('jwt')
    @Post('/pending/discard')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Update,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Discard pending rules',
        description: 'Reject one or more pending rules/memories.',
    })
    @ApiCreatedResponse({ type: KodyRulesArrayResponseDto })
    public async discardPendingKodyRules(@Body() body: RuleIdsDto) {
        return this.changeStatusKodyRulesUseCase.execute({
            ruleIds: body.ruleIds,
            status: KodyRulesStatus.REJECTED,
        });
    }

    @ApiBearerAuth('jwt')
    @Post('/pending/convert-updates-to-new')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Update,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Convert pending updates to new rules/memories',
        description:
            'For each pending update request, create a new active rule/memory and discard the original pending request.',
    })
    @ApiCreatedResponse({ type: KodyRulesArrayResponseDto })
    public async convertPendingUpdatesToNew(@Body() body: RuleIdsDto) {
        return this.convertPendingUpdatesToNewUseCase.execute(body);
    }

    @ApiBearerAuth('jwt')
    @Get('/check-sync-status')
    @UseGuards(PolicyGuard, KodyRulesTenantGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Check sync status',
        description: 'Return sync status flags for IDE and generator.',
    })
    @ApiQuery({ name: 'teamId', type: String, required: true })
    @ApiQuery({ name: 'repositoryId', type: String, required: false })
    @ApiOkResponse({ type: KodyRulesSyncStatusResponseDto })
    public async checkSyncStatus(
        @Query('teamId')
        teamId: string,
        @Query('repositoryId')
        repositoryId?: string,
    ) {
        return this.checkSyncStatusUseCase.execute(teamId, repositoryId);
    }

    @ApiBearerAuth('jwt')
    @Get('/past-reviewers')
    @UseGuards(PolicyGuard, KodyRulesTenantGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'List past reviewers',
        description:
            'Candidate git reviewers (current members ∪ PR authors in the window) a client can exclude from Kody Rules learning.',
    })
    @ApiQuery({ name: 'teamId', type: String, required: true })
    @ApiQuery({ name: 'repositoryId', type: String, required: false })
    @ApiQuery({ name: 'months', type: Number, required: false })
    public async listPastReviewers(
        @Query('teamId') teamId: string,
        @Query('repositoryId') repositoryId?: string,
        @Query('months') months?: string,
    ) {
        // A member scoped to some repositories names one of them (`global`
        // is no repository); the list spans its connection's members and
        // authors, and the use case holds that connection to the grants.
        const readable = await this.readableRepositories();
        if (
            readable !== null &&
            (!repositoryId ||
                repositoryId === 'global' ||
                !readable.includes(String(repositoryId)))
        ) {
            throw new ForbiddenException(
                'Name a repository of the Git connections you are granted.',
            );
        }
        const restriction = await this.connectionAccess.restrictionFor(
            this.request.user,
        );
        // Just parse the query string here; the use-case validates/bounds it.
        return this.listPastReviewersUseCase.execute({
            teamId,
            repositoryId,
            months: months !== undefined ? Number(months) : undefined,
            readableConnectionIds: restriction?.connectionIds ?? null,
        });
    }

    @ApiBearerAuth('jwt')
    @Post('/sync-ide-rules')
    @UseGuards(PolicyGuard, KodyRulesTenantGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Create,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Sync IDE rules',
        description: 'Sync IDE rules for a repository.',
    })
    @ApiNoContentResponse({ description: 'Sync started' })
    public async syncIdeRules(
        @Body() body: { teamId: string; repositoryId: string },
    ) {
        const respositories = [body.repositoryId];

        return this.syncSelectedReposKodyRulesUseCase.execute({
            teamId: body.teamId,
            repositoriesIds: respositories,
        });
    }

    @ApiBearerAuth('jwt')
    @Post('/fast-sync-ide-rules')
    @UseGuards(PolicyGuard, KodyRulesTenantGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Create,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Fast sync IDE rules',
        description: 'Fast sync IDE rules with optional limits.',
    })
    @ApiCreatedResponse({ type: KodyRulesFastSyncResponseDto })
    public async fastSyncIdeRules(
        @Body()
        body: {
            teamId: string;
            repositoryId: string;
            maxFiles?: number;
            maxFileSizeBytes?: number;
            maxTotalBytes?: number;
        },
    ) {
        return this.fastSyncIdeRulesUseCase.execute(body);
    }

    @ApiBearerAuth('jwt')
    @Get('/global-source-repositories')
    @UseGuards(PolicyGuard, KodyRulesTenantGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'List global-rules source repositories',
        description:
            'Return the repositories currently selected as sources of global Kody Rules.',
    })
    @ApiQuery({ name: 'teamId', type: String, required: true })
    public async getGlobalSourceRepositories(@Query('teamId') teamId: string) {
        const [repositories, readable] = await Promise.all([
            this.getGlobalRulesSourceRepositoriesUseCase.execute({ teamId }),
            this.readableRepositories(),
        ]);
        if (readable === null) return repositories;
        const allowed = new Set(readable.map(String));
        return repositories.filter((repository) =>
            allowed.has(String(repository?.id)),
        );
    }

    @ApiBearerAuth('jwt')
    @Get('/global-source-repositories/import-status')
    @UseGuards(PolicyGuard, KodyRulesTenantGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Global-rules import quota status',
        description:
            'Return the plan tier (free/trial/paid), the import limit, and how many global rules are already imported, so the UI can gate the control.',
    })
    @ApiQuery({ name: 'teamId', type: String, required: true })
    public async getGlobalRulesImportStatus(@Query('teamId') teamId: string) {
        return this.getGlobalRulesImportStatusUseCase.execute({ teamId });
    }

    @ApiBearerAuth('jwt')
    @Post('/global-source-repositories')
    @UseGuards(PolicyGuard, KodyRulesTenantGuard)
    // Global rules reach every repository of the workspace.
    @CheckPolicies(
        checkWorkspacePermissions({
            action: Action.Create,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Set global-rules source repositories',
        description:
            'Persist the selected source repositories for global Kody Rules; imports added repos and removes rules from deselected ones.',
    })
    public async setGlobalSourceRepositories(
        @Body()
        body: {
            teamId: string;
            repositories: GlobalRulesSourceRepository[];
        },
    ) {
        return this.updateGlobalRulesSourceRepositoriesUseCase.execute({
            teamId: body.teamId,
            repositories: body.repositories ?? [],
        });
    }

    @ApiBearerAuth('jwt')
    @Post('/resync-global-rules')
    @UseGuards(PolicyGuard, KodyRulesTenantGuard)
    // Global rules reach every repository of the workspace.
    @CheckPolicies(
        checkWorkspacePermissions({
            action: Action.Create,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Resync global rules',
        description:
            'Re-scan every configured source repository into the global scope (covers direct-push changes).',
    })
    public async resyncGlobalRules(@Body() body: { teamId: string }) {
        return this.resyncGlobalRulesUseCase.execute({ teamId: body.teamId });
    }

    @ApiBearerAuth('jwt')
    @Get('/pending')
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'List pending rules and memories',
        description:
            'Return every pending Kody Rule and Memory for the org (optionally scoped to a repository), with counts for the Pending badge.',
    })
    @ApiQuery({ name: 'repositoryId', type: String, required: false })
    @ApiOkResponse({ type: KodyRulesPendingResponseDto })
    public async getPending(@Query('repositoryId') repositoryId?: string) {
        return this.getPendingKodyRulesUseCase.execute({ repositoryId });
    }

    @ApiBearerAuth('jwt')
    @Get('/agent-instruction-files')
    @UseGuards(PolicyGuard, KodyRulesTenantGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'List coding-agent instruction files',
        description:
            'The coding-agent instruction files (CLAUDE.md, AGENTS.md, .cursor/rules, Copilot instructions) on the default branch of each selected repository. Shown before a team turns on "use coding-agent instructions in reviews"; these files are never turned into Kody Rules.',
    })
    @ApiQuery({ name: 'teamId', type: String, required: true })
    @ApiOkResponse({ type: ApiArrayResponseDto })
    public async listAgentInstructionFiles(@Query('teamId') teamId: string) {
        return this.listAgentInstructionFilesUseCase.execute({ teamId });
    }

    @ApiBearerAuth('jwt')
    @Get('/inherited-rules')
    @UseGuards(PolicyGuard, KodyRulesTenantGuard)
    @CheckPolicies(
        checkRepoPermissions({
            action: Action.Read,
            resource: ResourceType.KodyRules,
            repo: {
                key: {
                    query: 'repositoryId',
                },
            },
        }),
    )
    @ApiOperation({
        summary: 'Get inherited rules',
        description: 'Return global and repository inherited rules.',
    })
    @ApiOkResponse({ type: KodyRulesInheritedResponseDto })
    public async getInheritedRules(
        @Query('teamId') teamId: string,
        @Query('repositoryId') repositoryId: string,
        @Query('directoryId') directoryId?: string,
    ) {
        if (!this.request.user.organization.uuid) {
            throw new Error('Organization ID not found');
        }

        if (!teamId) {
            throw new Error('Team ID is required');
        }

        if (!repositoryId) {
            throw new Error('Repository ID is required');
        }

        return this.getInheritedRulesKodyRulesUseCase.execute(
            {
                organizationId: this.request.user.organization.uuid,
                teamId,
            },
            repositoryId,
            directoryId,
        );
    }

    // NOT USED IN WEB - INTERNAL USE ONLY
    @ApiBearerAuth('jwt')
    @Post('/resync-ide-rules')
    @UseGuards(PolicyGuard, KodyRulesTenantGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Create,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Resync IDE rules',
        description: 'Resync IDE rules (internal).',
    })
    @ApiNoContentResponse({ description: 'Resync started' })
    public async resyncIdeRules(
        @Body() body: { teamId: string; repositoryId: string; path?: string },
    ) {
        const respositories = [body.repositoryId];

        return this.resyncRulesFromIdeUseCase.execute({
            teamId: body.teamId,
            repositoriesIds: respositories,
            path: body.path,
        });
    }

    @ApiBearerAuth('jwt')
    @Post('/imported/manage')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Update,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary:
            'Pause / resume / delete rules imported from coding-agent files',
        description:
            'Acts in bulk on the frozen Kody Rules a repository imported from ' +
            'coding-agent files (CLAUDE.md, .cursor/rules, ...). Used by the ' +
            'frozen-rules notice on the Kody Rules page. See ' +
            'ManageImportedRulesAction for action semantics.',
    })
    @ApiOkResponse({ type: ApiObjectResponseDto })
    public async manageImportedRules(@Body() body: ManageImportedKodyRulesDto) {
        const organizationId = this.request.user.organization.uuid;
        if (!organizationId) {
            throw new Error('Organization ID not found');
        }

        const teamId = (this.request.user as any).team?.uuid;

        return this.manageImportedKodyRulesUseCase.execute({
            organizationAndTeamData: { organizationId, teamId },
            repositoryId: body.repositoryId,
            action: body.action,
        });
    }

    @ApiBearerAuth('jwt')
    @Get('/imported/count')
    @UseGuards(PolicyGuard, KodyRulesTenantGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Count rules imported from coding-agent files per status',
        description:
            'Returns { active, paused, deleted } counts of the frozen rules a ' +
            'repository imported from coding-agent files. repositoryId=global ' +
            'counts the ones stored at the global scope. Drives the ' +
            'frozen-rules notice on the Kody Rules page.',
    })
    @ApiQuery({ name: 'repositoryId', type: String, required: true })
    @ApiQuery({ name: 'teamId', type: String, required: true })
    @ApiOkResponse({ type: ApiObjectResponseDto })
    public async countImportedRules(
        @Query('repositoryId') repositoryId: string,
        @Query('teamId') teamId: string,
    ) {
        const organizationId = this.request.user.organization.uuid;
        if (!organizationId) {
            throw new Error('Organization ID not found');
        }

        return this.manageImportedKodyRulesUseCase.count({
            organizationAndTeamData: { organizationId, teamId },
            repositoryId,
        });
    }
}
