import {
    BadRequestException,
    Body,
    Controller,
    Delete,
    ForbiddenException,
    Get,
    Inject,
    Post,
    Put,
    Query,
    UseGuards,
} from '@nestjs/common';
import { REQUEST } from '@nestjs/core';
import { UserRequest } from '@libs/core/infrastructure/config/types/http/user-request.type';
import { ConnectionAccessService } from '@libs/identity/infrastructure/adapters/services/permissions/connection-access.service';
import {
    assertConnectionReadable,
    readableConnectionIds,
} from '@libs/identity/infrastructure/adapters/services/permissions/connection-read';
import { GetAreaRiskMapUseCase } from '../use-cases/get-area-risk-map.use-case';
import {
    AppliesConnectionScope,
    CheckPolicies,
    PolicyGuard,
} from '@libs/identity/infrastructure/adapters/services/permissions/policy.guard';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import {
    checkPermissions,
    checkRepoPermissions,
} from '@libs/identity/infrastructure/adapters/services/permissions/policy.handlers';
import { Repository } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { PullRequestState } from '@libs/core/domain/enums';
import { GetCodeManagementMemberListUseCase } from '@libs/platform/application/use-cases/codeManagement/get-code-management-members-list.use-case';
import { GetMemberLabelsUseCase } from '@libs/platform/application/use-cases/codeManagement/get-member-labels.use-case';
import { CreateIntegrationUseCase } from '@libs/platform/application/use-cases/codeManagement/create-integration.use-case';
import { CreateRepositoriesUseCase } from '@libs/platform/application/use-cases/codeManagement/create-repositories';
import { GetRepositoriesUseCase } from '@libs/platform/application/use-cases/codeManagement/get-repositories';
import { GetSelectedRepositoriesUseCase } from '@libs/platform/application/use-cases/codeManagement/get-selected-repositories.use-case';
import { GetPRsUseCase } from '@libs/platform/application/use-cases/codeManagement/get-prs.use-case';
import { FinishOnboardingUseCase } from '@libs/platform/application/use-cases/codeManagement/finish-onboarding.use-case';
import { DeleteIntegrationUseCase } from '@libs/platform/application/use-cases/codeManagement/delete-integration.use-case';
import { DeleteIntegrationAndRepositoriesUseCase } from '@libs/platform/application/use-cases/codeManagement/delete-integration-and-repositories.use-case';
import { GetRepositoryTreeByDirectoryUseCase } from '@libs/platform/application/use-cases/codeManagement/get-repository-tree-by-directory.use-case';
import { GetPRsByRepoUseCase } from '@libs/platform/application/use-cases/codeManagement/get-prs-repo.use-case';
import { GetWebhookStatusUseCase } from '@libs/platform/application/use-cases/codeManagement/get-webhook-status.use-case';
import { GetWebhookCreationFailuresUseCase } from '@libs/platform/application/use-cases/codeManagement/get-webhook-creation-failures.use-case';
import {
    GetRepositorySelectionUseCase,
    PreviewAllRepositoriesUseCase,
    SetRepositorySelectionUseCase,
} from '@libs/platform/application/use-cases/codeManagement/repository-selection.use-cases';
import { SearchCodeManagementUsersUseCase } from '@libs/platform/application/use-cases/codeManagement/search-code-management-users.use-case';
import { GetCurrentCodeManagementUserUseCase } from '@libs/platform/application/use-cases/codeManagement/get-current-code-management-user.use-case';
import { FinishOnboardingDTO } from '@libs/platform/dtos/finish-onboarding.dto';
import { GetRepositoryTreeByDirectoryDto } from '@libs/platform/dtos/get-repository-tree-by-directory.dto';
import { WebhookStatusQueryDto } from '../dtos/webhook-status-query.dto';
import { AreaRiskMapQueryDto } from '../dtos/area-risk-map-query.dto';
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
    CodeManagementPullRequestsResponseDto,
    CodeManagementRepositoriesCreateResponseDto,
    CodeManagementRepositoriesResponseDto,
    CodeManagementSearchUsersResponseDto,
    CodeManagementCurrentUserResponseDto,
    CodeManagementRepositoryTreeResponseDto,
    CodeManagementWebhookStatusResponseDto,
    CodeManagementWebhookCreationFailuresResponseDto,
} from '../dtos/code-management.response.dto';
import { TenantScopeGuard } from '../guards/tenant-scope.guard';
@ApiTags('Code Management')
@ApiBearerAuth('jwt')
@ApiStandardResponses()
@UseGuards(TenantScopeGuard)
@Controller('code-management')
export class CodeManagementController {
    constructor(
        private readonly getCodeManagementMemberListUseCase: GetCodeManagementMemberListUseCase,
        private readonly getMemberLabelsUseCase: GetMemberLabelsUseCase,
        private readonly createIntegrationUseCase: CreateIntegrationUseCase,
        private readonly createRepositoriesUseCase: CreateRepositoriesUseCase,
        private readonly getRepositoriesUseCase: GetRepositoriesUseCase,
        private readonly getSelectedRepositoriesUseCase: GetSelectedRepositoriesUseCase,
        private readonly getPRsUseCase: GetPRsUseCase,
        private readonly finishOnboardingUseCase: FinishOnboardingUseCase,
        private readonly deleteIntegrationUseCase: DeleteIntegrationUseCase,
        private readonly deleteIntegrationAndRepositoriesUseCase: DeleteIntegrationAndRepositoriesUseCase,
        private readonly getRepositoryTreeByDirectoryUseCase: GetRepositoryTreeByDirectoryUseCase,
        private readonly getPRsByRepoUseCase: GetPRsByRepoUseCase,
        private readonly getWebhookStatusUseCase: GetWebhookStatusUseCase,
        private readonly getWebhookCreationFailuresUseCase: GetWebhookCreationFailuresUseCase,
        private readonly searchCodeManagementUsersUseCase: SearchCodeManagementUsersUseCase,
        private readonly getCurrentCodeManagementUserUseCase: GetCurrentCodeManagementUserUseCase,
        private readonly getAreaRiskMapUseCase: GetAreaRiskMapUseCase,

        @Inject(REQUEST)
        private readonly request: UserRequest,
        private readonly getRepositorySelectionUseCase: GetRepositorySelectionUseCase,
        private readonly setRepositorySelectionUseCase: SetRepositorySelectionUseCase,
        private readonly previewAllRepositoriesUseCase: PreviewAllRepositoriesUseCase,
        private readonly connectionAccess: ConnectionAccessService,
    ) {}

    @Get('/area-risk-map')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkRepoPermissions({
            action: Action.Read,
            resource: ResourceType.CodeReviewSettings,
            repo: { key: { query: 'repositoryId' } },
        }),
    )
    @ApiOperation({ summary: 'Read historical code-area risk evidence' })
    @ApiQuery({ name: 'repositoryId', required: true })
    @ApiQuery({ name: 'teamId', required: true })
    public async getAreaRiskMap(@Query() query: AreaRiskMapQueryDto) {
        const organizationId = this.request?.user?.organization?.uuid;
        if (!organizationId)
            throw new BadRequestException('organizationId required');
        return this.getAreaRiskMapUseCase.execute({
            organizationId,
            teamId: query.teamId,
            repositoryId: query.repositoryId,
        });
    }

    @Get('/repositories/org')
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.CodeReviewSettings,
        }),
    )
    @ApiOperation({
        summary: 'List repositories by organization/team',
        description:
            'Returns repositories available to the team within the selected organization.',
    })
    @ApiQuery({ name: 'teamId', required: true })
    @ApiQuery({
        name: 'organizationSelected',
        required: false,
        description: 'Organization selection filter (provider-specific).',
    })
    @ApiQuery({ name: 'isSelected', required: false, type: Boolean })
    @ApiQuery({ name: 'page', required: false, type: Number })
    @ApiQuery({ name: 'perPage', required: false, type: Number })
    @ApiQuery({
        name: 'connectionId',
        required: false,
        description:
            'The Git connection to list; every connection of the workspace when absent.',
    })
    @ApiOkResponse({ type: CodeManagementRepositoriesResponseDto })
    public async getRepositories(
        @Query()
        query: {
            teamId: string;
            organizationSelected: any;
            isSelected?: boolean;
            page?: number;
            perPage?: number;
            connectionId?: string;
        },
    ) {
        const restriction = await this.readRestriction();
        assertConnectionReadable(restriction, query.connectionId);
        return this.getRepositoriesUseCase.execute({
            ...query,
            readableConnectionIds: readableConnectionIds(restriction),
        });
    }

    @Get('/repositories/selected')
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.CodeReviewSettings,
        }),
    )
    @ApiOperation({
        summary: 'List selected repositories',
        description: 'Returns repositories explicitly selected for the team.',
    })
    @ApiQuery({ name: 'teamId', required: true })
    @ApiQuery({ name: 'page', required: false, type: Number })
    @ApiQuery({ name: 'perPage', required: false, type: Number })
    @ApiOkResponse({ type: CodeManagementRepositoriesResponseDto })
    public async getSelectedRepositories(
        @Query()
        query: {
            teamId: string;
            page?: number;
            perPage?: number;
        },
    ) {
        return this.getSelectedRepositoriesUseCase.execute(query);
    }

    @Post('/auth-integration')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Create,
            resource: ResourceType.GitSettings,
        }),
    )
    @ApiOperation({
        summary: 'Authorize integration',
        description:
            'Creates or updates a code management integration. For GitHub this is driven by the OAuth flow or a token-based integration.',
    })
    public async authIntegrationToken(@Body() body: any) {
        return this.createIntegrationUseCase.execute(body);
    }

    @Post('/repositories')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        // The same grant as the other writes of a connection's repository
        // selection (the selection mode, removing a repository).
        checkPermissions({
            action: Action.Create,
            resource: ResourceType.GitSettings,
        }),
    )
    @ApiOperation({
        summary: 'Create repositories',
        description:
            'Creates or updates repositories for a team (replace or append).',
    })
    @ApiCreatedResponse({ type: CodeManagementRepositoriesCreateResponseDto })
    public async createRepositories(
        @Body()
        body: {
            repositories: Repository[];
            teamId: string;
            /** The Git connection the repositories belong to; required when the workspace has several. */
            connectionId?: string;
            type?: 'replace' | 'append';
            /**
             * Set by the chunked save on every request but the last, so
             * webhooks are reconciled once against the complete selection
             * instead of against each partially-persisted chunk.
             */
            deferWebhooks?: boolean;
        },
    ) {
        // Field by field: the use case also takes options that only callers
        // inside the API may set.
        return this.createRepositoriesUseCase.execute({
            repositories: body?.repositories,
            teamId: body?.teamId,
            connectionId: body?.connectionId,
            type: body?.type,
            deferWebhooks: body?.deferWebhooks,
        });
    }

    @Post('/repositories/remove')
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Delete,
            resource: ResourceType.GitSettings,
        }),
    )
    @ApiOperation({ summary: 'Remove one repository from a manual selection' })
    public async removeRepository(
        @Body()
        body: {
            teamId: string;
            connectionId: string;
            repositoryId: string | number;
        },
    ) {
        const repositoryId =
            typeof body?.repositoryId === 'string' ||
            typeof body?.repositoryId === 'number'
                ? String(body.repositoryId)
                      .replace(/\p{Cf}/gu, '')
                      .trim()
                : '';
        if (
            typeof body?.teamId !== 'string' ||
            !body.teamId ||
            typeof body.connectionId !== 'string' ||
            !body.connectionId ||
            !repositoryId
        ) {
            throw new BadRequestException(
                'Team, connection and repository are required.',
            );
        }
        const connectionId = await this.memberListConnection(body.connectionId);
        const result = await this.createRepositoriesUseCase.execute(
            { teamId: body.teamId, connectionId },
            repositoryId,
        );
        if (!result.status) throw new BadRequestException(result.message);
        return result;
    }

    @Get('/repository-selection')
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.CodeReviewSettings,
        }),
    )
    @ApiOperation({
        summary: 'Get the repository selection mode',
        description:
            'Whether the team picks repositories by hand or reviews every repository its git integration can see, and the progress of the automatic sync.',
    })
    @ApiQuery({ name: 'teamId', required: true })
    @ApiQuery({ name: 'connectionId', required: false })
    public async getRepositorySelection(
        @Query() query: { teamId: string; connectionId?: string },
    ) {
        const integrationId = await this.memberListConnection(
            query.connectionId,
        );
        return this.getRepositorySelectionUseCase.execute({
            organizationAndTeamData: {
                organizationId: this.request?.user?.organization?.uuid,
                teamId: query.teamId,
                ...(integrationId ? { integrationId } : {}),
            },
        });
    }

    @Get('/repository-selection/preview')
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Create,
            resource: ResourceType.GitSettings,
        }),
    )
    @ApiOperation({
        summary: 'Preview reviewing every repository',
        description:
            'How many repositories turning on "review every repository" would add, without changing anything.',
    })
    @ApiQuery({ name: 'teamId', required: true })
    @ApiQuery({ name: 'connectionId', required: false })
    @ApiQuery({
        name: 'includeForksAndMirrors',
        required: false,
        type: Boolean,
    })
    public async previewRepositorySelection(
        @Query()
        query: {
            teamId: string;
            connectionId?: string;
            includeForksAndMirrors?: string;
        },
    ) {
        const integrationId = await this.memberListConnection(
            query.connectionId,
        );
        return this.previewAllRepositoriesUseCase.execute({
            organizationAndTeamData: {
                organizationId: this.request?.user?.organization?.uuid,
                teamId: query.teamId,
                ...(integrationId ? { integrationId } : {}),
            },
            includeForksAndMirrors: query.includeForksAndMirrors === 'true',
        });
    }

    @Put('/repository-selection')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Create,
            resource: ResourceType.GitSettings,
        }),
    )
    @ApiOperation({
        summary: 'Set the repository selection mode',
        description:
            'Switches between manual selection and reviewing every repository the git integration can see. Turning it on starts the first sync in the background.',
    })
    public async setRepositorySelection(
        @Body()
        body: {
            teamId: string;
            connectionId?: string;
            mode: 'manual' | 'all';
            includeForksAndMirrors?: boolean;
        },
    ) {
        return this.setRepositorySelectionUseCase.execute({
            organizationAndTeamData: {
                organizationId: this.request?.user?.organization?.uuid,
                teamId: body.teamId,
                ...(body.connectionId
                    ? { integrationId: body.connectionId }
                    : {}),
            },
            mode: body.mode,
            includeForksAndMirrors: body.includeForksAndMirrors,
            actorUserId: this.request?.user?.uuid,
        });
    }

    @Get('/organization-members')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.UserSettings,
        }),
    )
    @ApiOperation({
        summary: 'List organization members',
        description:
            'Returns members from the connected code platform. A "unavailable" status means the platform could not be reached and the empty list must not be read as an empty organization.',
    })
    @ApiQuery({ name: 'teamId', required: true })
    @ApiQuery({ name: 'connectionId', required: false })
    public async getOrganizationMembers(
        @Query() query: { teamId: string; connectionId?: string },
    ) {
        return this.getCodeManagementMemberListUseCase.execute(
            query.teamId,
            {},
            await this.memberListConnection(query.connectionId),
        );
    }

    @Get('/organization-members/labels')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.UserSettings,
        }),
    )
    @ApiOperation({
        summary: 'Name seat holders by git id',
        description:
            'Maps git ids to the name stored on their pull requests. Ids with no stored pull request are left out.',
    })
    @ApiQuery({ name: 'teamId', required: true })
    @ApiQuery({
        name: 'ids',
        required: true,
        description: 'Comma-separated git ids',
    })
    public async getOrganizationMemberLabels(
        @Query() query: { teamId: string; ids?: string | string[] },
    ) {
        const ids = [query.ids ?? []].flat().join(',');

        return this.getMemberLabelsUseCase.execute(
            query.teamId,
            ids.split(','),
        );
    }

    @Post('/organization-members/refresh')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Update,
            resource: ResourceType.UserSettings,
        }),
    )
    @ApiOperation({
        summary: 'Refresh organization members',
        description:
            'Clears the cached members list and re-fetches from the code platform.',
    })
    @ApiQuery({ name: 'teamId', required: true })
    @ApiQuery({ name: 'connectionId', required: false })
    public async refreshOrganizationMembers(
        @Query() query: { teamId: string; connectionId?: string },
    ) {
        return this.getCodeManagementMemberListUseCase.refreshMembers(
            query.teamId,
            await this.memberListConnection(query.connectionId),
        );
    }

    /**
     * The connection whose members a call reads. A member granted only some
     * connections reads one at a time; with a single grant that one is implied.
     */
    private async memberListConnection(
        requested?: string,
    ): Promise<string | undefined> {
        const restriction = await this.readRestriction();
        assertConnectionReadable(restriction, requested);
        if (requested) return requested;
        if (!restriction) return undefined;
        if (restriction.connectionIds.size !== 1) {
            throw new ForbiddenException(
                'Name one of your Git connections (connectionId).',
            );
        }
        return [...restriction.connectionIds][0];
    }

    @Get('/get-prs')
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.PullRequests,
        }),
    )
    @ApiOperation({
        summary: 'List pull requests',
        description:
            'Pull requests of the last 30 days, open, closed and merged unless `state` is given: up to 20 per repository.',
    })
    @ApiQuery({ name: 'teamId', required: true })
    @ApiQuery({ name: 'number', required: false, type: Number })
    @ApiQuery({ name: 'title', required: false })
    @ApiQuery({ name: 'url', required: false })
    @ApiQuery({ name: 'repositoryId', required: false })
    @ApiQuery({ name: 'repositoryName', required: false })
    @ApiQuery({ name: 'repository', required: false })
    @ApiQuery({ name: 'state', required: false, enum: PullRequestState })
    @ApiOkResponse({ type: CodeManagementPullRequestsResponseDto })
    public async getPRs(
        @Query()
        query: {
            teamId: string;
            number?: number;
            title?: string;
            url?: string;
            repositoryId?: string;
            repositoryName?: string;
            repository?: string;
            state?: PullRequestState;
        },
    ) {
        // A member granted some connections names one of their
        // repositories, and every identifier given has to be one of them.
        const restriction = await this.readRestriction();
        const named = [
            ...(query.repositoryId ? [{ id: query.repositoryId }] : []),
            ...[query.repositoryName, query.repository]
                .filter((name): name is string => !!name)
                .map((name) => ({ name })),
        ];
        if (
            restriction &&
            (!named.length ||
                !named.every((repository) =>
                    restriction.allowsRepository(repository),
                ))
        ) {
            throw new ForbiddenException(
                'Name a repository of the Git connections you are granted.',
            );
        }
        return await this.getPRsUseCase.execute({
            teamId: query.teamId,
            number: query.number,
            title: query.title,
            url: query.url,
            repositoryId: query.repositoryId,
            repositoryName: query.repositoryName,
            repository: query.repository,
            state: query.state,
        });
    }

    @Get('/get-prs-repo')
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.PullRequests,
        }),
    )
    @ApiOperation({
        summary: 'List pull requests by repository',
        description:
            'Pull requests of a repository, up to 20: of the last 30 days unless dates are given, in any state unless `state` is given.',
    })
    @ApiQuery({ name: 'teamId', required: true })
    @ApiQuery({ name: 'repositoryId', required: true })
    @ApiQuery({ name: 'number', required: false, type: Number })
    @ApiQuery({ name: 'startDate', required: false })
    @ApiQuery({ name: 'endDate', required: false })
    @ApiQuery({ name: 'author', required: false })
    @ApiQuery({ name: 'branch', required: false })
    @ApiQuery({ name: 'title', required: false })
    @ApiQuery({ name: 'state', required: false, enum: PullRequestState })
    @ApiOkResponse({ type: CodeManagementPullRequestsResponseDto })
    public async getPRsByRepo(
        @Query()
        query: {
            teamId: string;
            repositoryId: string;
            number?: number;
            startDate?: string;
            endDate?: string;
            author?: string;
            branch?: string;
            title?: string;
            state?: PullRequestState;
        },
    ) {
        const { teamId, repositoryId, ...filters } = query;
        const restriction = await this.readRestriction();
        if (
            restriction &&
            !restriction.allowsRepository({ id: repositoryId })
        ) {
            throw new ForbiddenException(
                'You are not granted the Git connection of this repository.',
            );
        }
        return await this.getPRsByRepoUseCase.execute({
            teamId,
            repositoryId,
            filters,
        });
    }

    @Post('/finish-onboarding')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Create,
            resource: ResourceType.CodeReviewSettings,
        }),
    )
    @ApiOperation({
        summary: 'Finish onboarding',
        description: 'Completes onboarding by running a review setup flow.',
    })
    @ApiNoContentResponse({ description: 'Onboarding completed' })
    public async onboardingReviewPR(
        @Body()
        body: FinishOnboardingDTO,
    ) {
        return await this.finishOnboardingUseCase.execute(body);
    }

    @Delete('/delete-integration')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Delete,
            resource: ResourceType.GitSettings,
        }),
    )
    @ApiOperation({
        summary: 'Delete integration',
        description: 'Removes a code management integration for the team.',
    })
    @ApiNoContentResponse({ description: 'Integration deleted' })
    @ApiQuery({
        name: 'connectionId',
        required: false,
        description:
            'The Git connection to reset; required when the workspace has several.',
    })
    @ApiQuery({
        name: 'workspacePlanTo',
        required: false,
        description:
            "Where the workspace plan goes when the reset connection holds it and others remain: another connection's id, or `next` (default), the next connection added, held for 30 days.",
    })
    public async deleteIntegration(
        @Query()
        query: {
            teamId: string;
            connectionId?: string;
            workspacePlanTo?: string;
        },
    ) {
        const organizationId = this.request?.user?.organization?.uuid;

        if (!organizationId) {
            throw new BadRequestException(
                'organizationId not found in request',
            );
        }

        return await this.deleteIntegrationUseCase.execute({
            organizationId,
            teamId: query.teamId,
            connectionId: query.connectionId,
            workspacePlanTo: query.workspacePlanTo,
        });
    }

    @Delete('/delete-integration-and-repositories')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Delete,
            resource: ResourceType.GitSettings,
        }),
    )
    @ApiOperation({
        summary: 'Delete integration and repositories',
        description:
            'Removes integration and associated repositories for the team.',
    })
    @ApiNoContentResponse({
        description: 'Integration and repositories deleted',
    })
    @ApiQuery({
        name: 'connectionId',
        required: false,
        description:
            'The Git connection to reset; required when the workspace has several.',
    })
    @ApiQuery({
        name: 'workspacePlanTo',
        required: false,
        description:
            "Where the workspace plan goes when the reset connection holds it and others remain: another connection's id, or `next` (default), the next connection added, held for 30 days.",
    })
    public async deleteIntegrationAndRepositories(
        @Query()
        query: {
            teamId: string;
            connectionId?: string;
            workspacePlanTo?: string;
        },
    ) {
        const organizationId = this.request?.user?.organization?.uuid;

        if (!organizationId) {
            throw new BadRequestException(
                'organizationId not found in request',
            );
        }

        return await this.deleteIntegrationAndRepositoriesUseCase.execute({
            organizationId,
            teamId: query.teamId,
            connectionId: query.connectionId,
            workspacePlanTo: query.workspacePlanTo,
        });
    }

    @Get('/get-repository-tree-by-directory')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkRepoPermissions({
            action: Action.Read,
            resource: ResourceType.CodeReviewSettings,
            repo: {
                key: { query: 'repositoryId' },
            },
        }),
    )
    @ApiOperation({
        summary: 'Get repository tree',
        description:
            'Returns the directory tree for a repository starting from a path.',
    })
    @ApiOkResponse({ type: CodeManagementRepositoryTreeResponseDto })
    public async getRepositoryTreeByDirectory(
        @Query() query: GetRepositoryTreeByDirectoryDto,
    ) {
        const organizationId = this.request?.user?.organization?.uuid;

        if (!organizationId) {
            throw new BadRequestException(
                'organizationId not found in request',
            );
        }

        return await this.getRepositoryTreeByDirectoryUseCase.execute({
            ...query,
            organizationId,
        });
    }

    @Get('/search-users')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.UserSettings,
        }),
    )
    @ApiOperation({
        summary: 'Search users',
        description: 'Searches users in the code management platform by query.',
    })
    @ApiQuery({ name: 'organizationId', required: true })
    @ApiQuery({ name: 'teamId', required: false })
    @ApiQuery({ name: 'q', required: false, description: 'Search query.' })
    @ApiQuery({ name: 'userId', required: false })
    @ApiQuery({ name: 'limit', required: false, type: Number })
    @ApiOkResponse({ type: CodeManagementSearchUsersResponseDto })
    public async searchUsers(
        @Query()
        query: {
            organizationId: string;
            teamId?: string;
            q?: string;
            userId?: string;
            limit?: number;
        },
    ) {
        return await this.searchCodeManagementUsersUseCase.execute({
            // Scope to the caller's own organization. Trusting
            // query.organizationId let any logged-in user read another org's
            // users.
            organizationId: this.request?.user?.organization?.uuid,
            teamId: query.teamId,
            query: query.q,
            userId: query.userId,
            limit: query.limit ? Number(query.limit) : undefined,
        });
    }

    @Get('/current-user')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.UserSettings,
        }),
    )
    @ApiOperation({
        summary: 'Get current user',
        description:
            'Returns the current authenticated user in the code management platform.',
    })
    @ApiQuery({ name: 'organizationId', required: true })
    @ApiQuery({ name: 'teamId', required: false })
    @ApiOkResponse({ type: CodeManagementCurrentUserResponseDto })
    public async getCurrentUser(
        @Query()
        query: {
            organizationId: string;
            teamId?: string;
        },
    ) {
        return await this.getCurrentCodeManagementUserUseCase.execute({
            // Scope to the caller's own organization, not a query-supplied one.
            organizationId: this.request?.user?.organization?.uuid,
            teamId: query.teamId,
        });
    }

    // NOT USED IN WEB - INTERNAL USE ONLY
    // Not `/webhook-*`: in the cloud the load balancer sends `*/webhook*` to
    // the webhooks service (see __tests__/webhook-path-routing.spec.ts).
    @Get('/hook-status')
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.CodeReviewSettings,
        }),
    )
    @ApiOperation({
        summary: 'Get webhook status',
        description: 'Checks if the repository webhook is active.',
    })
    @ApiOkResponse({ type: CodeManagementWebhookStatusResponseDto })
    public async getWebhookStatus(
        @Query() query: WebhookStatusQueryDto,
    ): Promise<{ active: boolean }> {
        const restriction = await this.readRestriction();
        if (
            restriction &&
            !restriction.allowsRepository({ id: query.repositoryId })
        ) {
            throw new ForbiddenException(
                'You are not granted the Git connection of this repository.',
            );
        }
        // The caller's own organization, never one from the query.
        return this.getWebhookStatusUseCase.execute({
            organizationAndTeamData: {
                organizationId: this.request?.user?.organization?.uuid,
                teamId: query.teamId,
            },
            repositoryId: query.repositoryId,
        });
    }

    private readRestriction() {
        return this.connectionAccess.restrictionFor(this.request?.user);
    }

    // Not `/webhook-*`: in the cloud the load balancer sends `*/webhook*` to
    // the webhooks service (see __tests__/webhook-path-routing.spec.ts).
    @Get('/hook-failures')
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.CodeReviewSettings,
        }),
    )
    @ApiOperation({
        summary: 'List webhook creation failures',
        description:
            'Repositories whose webhook could not be created during the last repository selection save, with the reason returned by the provider.',
    })
    @ApiQuery({ name: 'teamId', required: true })
    @ApiQuery({
        name: 'connectionId',
        required: false,
        description:
            'The Git connection whose save is read; its own failures only.',
    })
    @ApiOkResponse({ type: CodeManagementWebhookCreationFailuresResponseDto })
    public async getWebhookCreationFailures(
        @Query() query: { teamId: string; connectionId?: string },
    ) {
        const organizationId = this.request?.user?.organization?.uuid;
        const integrationId = await this.memberListConnection(
            query.connectionId,
        );

        return this.getWebhookCreationFailuresUseCase.execute({
            organizationAndTeamData: {
                organizationId,
                teamId: query.teamId,
                ...(integrationId ? { integrationId } : {}),
            },
        });
    }
}
