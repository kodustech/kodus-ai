import {
    BadRequestException,
    Body,
    Controller,
    ForbiddenException,
    Get,
    Inject,
    Post,
    Query,
    Res,
    UseGuards,
} from '@nestjs/common';
import { CentralizedConfigConnectionScope } from '@libs/centralized-config/application/services/centralized-config-connection-scope.service';
import { ConnectionAccessService } from '@libs/identity/infrastructure/adapters/services/permissions/connection-access.service';
import { narrowParameterToConnections } from '@libs/organization/domain/parameters/utils/narrow-parameter-to-connections';
import { maskCliSecrets } from '@libs/code-review/domain/custom-agents/cli-secrets';
import { REQUEST } from '@nestjs/core';
import {
    ApiBadRequestResponse,
    ApiBearerAuth,
    ApiBody,
    ApiCreatedResponse,
    ApiOkResponse,
    ApiOperation,
    ApiQuery,
    ApiTags,
} from '@nestjs/swagger';
import { Response } from 'express';
import { ApiStandardResponses } from '../docs/api-standard-responses.decorator';
import {
    ApiArrayResponseDto,
    ApiStringResponseDto,
    ApiYamlStringResponseDto,
} from '../dtos/api-response.dto';
import {
    CodeReviewAutomationLabelsResponseDto,
    CodeReviewConfigResponseDto,
    CodeReviewParameterResponseDto,
    ParametersStoredResponseDto,
} from '../dtos/parameters-response.dto';

import { CentralizedConfigSyncUseCase } from '@libs/centralized-config/application/use-cases/centralized-config-sync.use-case';
import {
    CODE_BASE_CONFIG_SERVICE_TOKEN,
    ICodeBaseConfigService,
} from '@libs/code-review/domain/contracts/CodeBaseConfigService.contract';
import { CodeReviewVersion } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { UserRequest } from '@libs/core/infrastructure/config/types/http/user-request.type';
import { toRequestUserContext } from '@libs/identity/domain/user/types/request-user-context.type';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import {
    AppliesConnectionScope,
    CheckPolicies,
    PolicyGuard,
} from '@libs/identity/infrastructure/adapters/services/permissions/policy.guard';

import { DeleteRepositoryCodeReviewParameterUseCase } from '@libs/code-review/application/use-cases/configuration/delete-repository-code-review-parameter.use-case';
import { CentralizedConfigDownloadZipUseCase } from '@libs/centralized-config/application/use-cases/centralized-config-download-zip.use-case';
import { CentralizedConfigInitUseCase } from '@libs/centralized-config/application/use-cases/centralized-config-init.use-case';
import { GenerateKodusConfigFileUseCase } from '@libs/code-review/application/use-cases/configuration/generate-kodus-config-file.use-case';
import { GetCodeReviewParameterUseCase } from '@libs/code-review/application/use-cases/configuration/get-code-review-parameter.use-case';
import { GetCodeReviewScopesUseCase } from '@libs/code-review/application/use-cases/configuration/get-code-review-scopes.use-case';
import { ListCodeReviewAutomationLabelsWithStatusUseCase } from '@libs/code-review/application/use-cases/configuration/list-code-review-automation-labels-with-status.use-case';
import { UpdateCodeReviewParameterRepositoriesUseCase } from '@libs/code-review/application/use-cases/configuration/update-code-review-parameter-repositories-use-case';
import { UpdateOrCreateCodeReviewParameterUseCase } from '@libs/code-review/application/use-cases/configuration/update-or-create-code-review-parameter-use-case';
import { PreviewPrSummaryUseCase } from '@libs/code-review/application/use-cases/summary/preview-pr-summary.use-case';
import { LanguageValue, ParametersKey } from '@libs/core/domain/enums';
import {
    checkPermissions,
    checkRepoPermissions,
    checkWorkspacePermissions,
} from '@libs/identity/infrastructure/adapters/services/permissions/policy.handlers';
import { CreateOrUpdateParametersUseCase } from '@libs/organization/application/use-cases/parameters/create-or-update-use-case';
import { FindByKeyParametersUseCase } from '@libs/organization/application/use-cases/parameters/find-by-key-use-case';
import { GetDefaultConfigUseCase } from '@libs/organization/application/use-cases/parameters/get-default-config.use-case';
import { CreateOrUpdateCodeReviewParameterDto } from '@libs/organization/dtos/create-or-update-code-review-parameter.dto';
import { createApiValidationPipe } from '../utils/api-validation-pipe';
import { checkTeamParameterPermissions } from './parameters.policy';
import { DeleteRepositoryCodeReviewParameterDto } from '@libs/organization/dtos/delete-repository-code-review-parameter.dto';
import { PreviewPrSummaryDto } from '@libs/organization/dtos/preview-pr-summary.dto';
import { finished } from 'stream/promises';
import { TenantScopeGuard } from '../guards/tenant-scope.guard';

@ApiTags('Parameters')
@ApiBearerAuth('jwt')
@ApiStandardResponses()
@UseGuards(TenantScopeGuard)
@Controller('parameters')
export class ParametersController {
    constructor(
        @Inject(REQUEST)
        private readonly request: UserRequest,

        private readonly createOrUpdateParametersUseCase: CreateOrUpdateParametersUseCase,
        private readonly findByKeyParametersUseCase: FindByKeyParametersUseCase,
        private readonly updateOrCreateCodeReviewParameterUseCase: UpdateOrCreateCodeReviewParameterUseCase,
        private readonly updateCodeReviewParameterRepositoriesUseCase: UpdateCodeReviewParameterRepositoriesUseCase,
        private readonly generateKodusConfigFileUseCase: GenerateKodusConfigFileUseCase,
        private readonly deleteRepositoryCodeReviewParameterUseCase: DeleteRepositoryCodeReviewParameterUseCase,
        private readonly previewPrSummaryUseCase: PreviewPrSummaryUseCase,
        private readonly listCodeReviewAutomationLabelsWithStatusUseCase: ListCodeReviewAutomationLabelsWithStatusUseCase,
        private readonly getDefaultConfigUseCase: GetDefaultConfigUseCase,
        private readonly getCodeReviewParameterUseCase: GetCodeReviewParameterUseCase,
        private readonly getCodeReviewScopesUseCase: GetCodeReviewScopesUseCase,
        private readonly centralizedConfigSyncUseCase: CentralizedConfigSyncUseCase,
        private readonly centralizedConfigDownloadZipUseCase: CentralizedConfigDownloadZipUseCase,
        private readonly centralizedConfigInitUseCase: CentralizedConfigInitUseCase,

        @Inject(CODE_BASE_CONFIG_SERVICE_TOKEN)
        private readonly codeBaseConfigService: ICodeBaseConfigService,

        private readonly connectionAccess: ConnectionAccessService,

        private readonly connectionScope: CentralizedConfigConnectionScope,
    ) {}

    /** A team parameter is written for one team, named by the request. */
    private requireTeam(teamId: unknown): asserts teamId is string {
        if (typeof teamId !== 'string' || !teamId.trim()) {
            throw new BadRequestException('teamId is required');
        }
    }

    //#region Parameters
    @Post('/create-or-update')
    @ApiOperation({
        summary: 'Create or update parameter',
        description:
            'Create or update a parameter configuration by key. `language_config` is the language Kody writes reviews and comments in, for the whole team; its value is one of the language codes. Code review settings have their own operation, `create-or-update-code-review`.',
    })
    @ApiCreatedResponse({ type: ParametersStoredResponseDto })
    @ApiBody({
        schema: {
            type: 'object',
            required: ['key', 'configValue', 'organizationAndTeamData'],
            properties: {
                key: {
                    type: 'string',
                    enum: Object.values(ParametersKey),
                },
                configValue: {
                    oneOf: [
                        { type: 'object' },
                        { type: 'string', enum: Object.values(LanguageValue) },
                    ],
                },
                organizationAndTeamData: {
                    type: 'object',
                    required: ['teamId'],
                    properties: {
                        teamId: { type: 'string' },
                    },
                },
            },
            example: {
                key: ParametersKey.CODE_REVIEW_CONFIG,
                configValue: {
                    reviewOptions: { security: true },
                },
                organizationAndTeamData: {
                    teamId: 'c33ef663-70e7-4f43-9605-0bbef979b8e0',
                },
            },
        },
    })
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Create,
            resource: ResourceType.CodeReviewSettings,
        }),
        checkTeamParameterPermissions(),
    )
    public async createOrUpdate(
        @Body()
        body: {
            key: ParametersKey;
            configValue: any;
            organizationAndTeamData: { teamId: string };
        },
    ) {
        const organizationId = this.request?.user?.organization?.uuid;

        if (!organizationId) {
            throw new Error('Organization ID is missing from request');
        }

        // Written by the Git connection reset only: it decides which
        // connection takes the workspace plan.
        if (body.key === ParametersKey.GIT_CONNECTION_PLAN_RESERVATION) {
            throw new BadRequestException(
                'This parameter is set by resetting a Git connection.',
            );
        }

        this.requireTeam(body.organizationAndTeamData?.teamId);

        if (body.key === ParametersKey.CODE_REVIEW_CONFIG) {
            // The body is untyped here, so the global pipe validated nothing:
            // hold the value to the contract of /create-or-update-code-review.
            const validated: CreateOrUpdateCodeReviewParameterDto =
                await createApiValidationPipe().transform(
                    {
                        configValue: body.configValue,
                        organizationAndTeamData: body.organizationAndTeamData,
                    },
                    {
                        type: 'body',
                        metatype: CreateOrUpdateCodeReviewParameterDto,
                    },
                );

            return maskCliSecrets(
                await this.updateOrCreateCodeReviewParameterUseCase.execute({
                    actor: {
                        source: 'web',
                        organizationId,
                    },
                    configValue: validated.configValue,
                    organizationAndTeamData: {
                        organizationId,
                        teamId: validated.organizationAndTeamData.teamId,
                    },
                    requestUser: toRequestUserContext(this.request?.user),
                } as any),
            );
        }

        return maskCliSecrets(
            await this.createOrUpdateParametersUseCase.execute(
                body.key,
                body.configValue,
                {
                    organizationId,
                    teamId: body.organizationAndTeamData.teamId,
                },
            ),
        );
    }

    @Get('/find-by-key')
    @ApiQuery({
        name: 'key',
        enum: ParametersKey,
        type: String,
        required: true,
    })
    @ApiQuery({ name: 'teamId', type: String, required: true })
    @ApiOperation({
        summary: 'Find parameter by key',
        description: 'Return a parameter configuration by key for a team.',
    })
    @ApiOkResponse({ type: ParametersStoredResponseDto })
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.CodeReviewSettings,
        }),
    )
    public async findByKey(
        @Query('key') key: ParametersKey,
        @Query('teamId') teamId: string,
    ) {
        const organizationId = this.request?.user?.organization?.uuid;
        const [parameter, restriction] = await Promise.all([
            this.findByKeyParametersUseCase.execute(key, {
                teamId,
                organizationId,
            }),
            this.connectionAccess.restrictionFor(this.request?.user),
        ]);

        return maskCliSecrets(
            narrowParameterToConnections(key, parameter, restriction),
        );
    }

    //endregion
    //#region Code review routes

    @Get('/list-code-review-automation-labels')
    @ApiQuery({
        name: 'codeReviewVersion',
        enum: CodeReviewVersion,
        type: String,
        required: false,
    })
    @ApiQuery({ name: 'teamId', type: String, required: false })
    @ApiQuery({ name: 'repositoryId', type: String, required: false })
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.CodeReviewSettings,
        }),
    )
    @ApiOperation({
        summary: 'List automation labels',
        description: 'Return automation labels for code review.',
    })
    @ApiOkResponse({ type: CodeReviewAutomationLabelsResponseDto })
    public async listCodeReviewAutomationLabels(
        @Query('codeReviewVersion') codeReviewVersion?: CodeReviewVersion,
        @Query('teamId') teamId?: string,
        @Query('repositoryId') repositoryId?: string,
    ) {
        if (repositoryId && repositoryId !== 'global') {
            const restriction = await this.connectionAccess.restrictionFor(
                this.request?.user,
            );
            if (
                restriction &&
                !restriction.allowsRepository({ id: repositoryId })
            ) {
                throw new ForbiddenException(
                    'You are not granted the Git connection of this repository.',
                );
            }
        }
        return this.listCodeReviewAutomationLabelsWithStatusUseCase.execute({
            codeReviewVersion,
            teamId,
            repositoryId,
        });
    }

    @Post('/create-or-update-code-review')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Create,
            resource: ResourceType.CodeReviewSettings,
        }),
    )
    @ApiOperation({
        summary: 'Create or update code review config',
        description: 'Create or update code review parameters for a team.',
    })
    @ApiCreatedResponse({ type: ParametersStoredResponseDto })
    @ApiBadRequestResponse({
        description:
            'Validation error (e.g., configValue contains unsupported fields).',
    })
    public async updateOrCreateCodeReviewParameter(
        @Body()
        body: CreateOrUpdateCodeReviewParameterDto,
    ) {
        const organizationId = this.request?.user?.organization?.uuid;

        if (!organizationId) {
            throw new Error('Organization ID is missing from request');
        }

        return maskCliSecrets(
            await this.updateOrCreateCodeReviewParameterUseCase.execute({
                ...body,
                organizationAndTeamData: {
                    ...body.organizationAndTeamData,
                    organizationId,
                },
                requestUser: toRequestUserContext(this.request?.user),
            }),
        );
    }

    @Post('/update-code-review-parameter-repositories')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkPermissions({
            action: Action.Create,
            resource: ResourceType.CodeReviewSettings,
        }),
    )
    @ApiOperation({
        summary: 'Update code review repositories',
        description: 'Recalculate repositories for code review configuration.',
    })
    @ApiCreatedResponse({ type: ParametersStoredResponseDto })
    public async UpdateCodeReviewParameterRepositories(
        @Body()
        body: {
            organizationAndTeamData: { teamId: string };
        },
    ) {
        const organizationId = this.request?.user?.organization?.uuid;

        if (!organizationId) {
            throw new Error('Organization ID is missing from request');
        }

        this.requireTeam(body.organizationAndTeamData?.teamId);

        return maskCliSecrets(
            await this.updateCodeReviewParameterRepositoriesUseCase.execute({
                ...body,
                organizationAndTeamData: {
                    ...body.organizationAndTeamData,
                    organizationId,
                },
                actor: {
                    source: 'web',
                    organizationId,
                    userId: this.request?.user?.uuid,
                    userEmail: this.request?.user?.email,
                },
            }),
        );
    }

    @Get('/code-review-parameter')
    @ApiQuery({ name: 'teamId', type: String, required: true })
    @ApiQuery({
        name: 'includeFileOverlay',
        type: Boolean,
        required: false,
        description:
            "Overlay each repository's kodus-config.yml, read live from the git provider. Defaults to true; pass false for a fast response backed only by stored configuration.",
    })
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.CodeReviewSettings,
        }),
    )
    @ApiOperation({
        summary: 'Get code review parameter',
        description: 'Return code review configuration for the team.',
    })
    @ApiOkResponse({ type: CodeReviewParameterResponseDto })
    public async getCodeReviewParameter(
        @Query('teamId') teamId: string,
        @Query('includeFileOverlay') includeFileOverlay?: string,
    ) {
        return maskCliSecrets(
            await this.getCodeReviewParameterUseCase.execute(
                this.request.user,
                teamId,
                { includeFileOverlay: includeFileOverlay !== 'false' },
            ),
        );
    }

    @Get('/code-review-scopes')
    @ApiQuery({ name: 'teamId', type: String, required: true })
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.CodeReviewSettings,
        }),
    )
    @ApiOperation({
        summary: 'List code review scopes',
        description:
            'Repositories and configured directories as ids and names only, for scope pickers. Unlike /code-review-parameter it returns no configuration and never reads kodus-config.yml from the git provider.',
    })
    @ApiOkResponse({ type: ApiArrayResponseDto })
    public async getCodeReviewScopes(@Query('teamId') teamId: string) {
        return this.getCodeReviewScopesUseCase.execute(
            this.request.user,
            teamId,
        );
    }

    @Get('/default-code-review-parameter')
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.CodeReviewSettings,
        }),
    )
    @ApiOperation({
        summary: 'Get default code review config',
        description: 'Return the default code review configuration.',
    })
    @ApiOkResponse({ type: CodeReviewConfigResponseDto })
    public async getDefaultConfig() {
        return await this.getDefaultConfigUseCase.execute();
    }

    @Get('/generate-kodus-config-file')
    @ApiQuery({ name: 'teamId', type: String, required: true })
    @ApiQuery({ name: 'repositoryId', type: String, required: false })
    @ApiQuery({ name: 'directoryId', type: String, required: false })
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.CodeReviewSettings,
        }),
    )
    @ApiOperation({
        summary: 'Generate Kodus config file',
        description: 'Return a YAML config file for the repository/team.',
    })
    @ApiOkResponse({
        type: ApiYamlStringResponseDto,
        content: { 'application/x-yaml': {} },
    })
    public async GenerateKodusConfigFile(
        @Res() response: Response,
        @Query('teamId') teamId: string,
        @Query('repositoryId') repositoryId?: string,
        @Query('directoryId') directoryId?: string,
    ) {
        const { yamlString } =
            await this.generateKodusConfigFileUseCase.execute(
                teamId,
                repositoryId,
                directoryId,
            );

        response.set({
            'Content-Type': 'application/x-yaml',
            'Content-Disposition': 'attachment; filename=kodus-config.yml',
        });

        return response.send(yamlString);
    }

    @Post('/delete-repository-code-review-parameter')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkRepoPermissions({
            action: Action.Delete,
            resource: ResourceType.CodeReviewSettings,
            repo: {
                key: {
                    body: 'repositoryId',
                },
            },
        }),
    )
    @ApiOperation({
        summary: 'Delete repository code review parameter',
        description:
            'Remove repository-level overrides from code review config.',
    })
    @ApiCreatedResponse({ type: ParametersStoredResponseDto })
    public async deleteRepositoryCodeReviewParameter(
        @Body()
        body: DeleteRepositoryCodeReviewParameterDto,
    ) {
        return maskCliSecrets(
            await this.deleteRepositoryCodeReviewParameterUseCase.execute(body),
        );
    }
    //#endregion

    @Post('/preview-pr-summary')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        checkRepoPermissions({
            action: Action.Read,
            resource: ResourceType.CodeReviewSettings,
            repo: { key: { body: 'repository.id' } },
        }),
    )
    @ApiOperation({
        summary: 'Preview PR summary',
        description: 'Generate a preview summary for a pull request.',
    })
    @ApiCreatedResponse({ type: ApiStringResponseDto })
    public async previewPrSummary(
        @Body()
        body: PreviewPrSummaryDto,
    ) {
        const organizationId = this.request?.user?.organization?.uuid;

        if (!organizationId) {
            throw new Error('Organization ID is missing from request');
        }

        return this.previewPrSummaryUseCase.execute({
            ...body,
            organizationId,
        });
    }

    @Get('/e2b-ip')
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.CodeReviewSettings,
        }),
    )
    @ApiOperation({
        summary: 'Get E2B IP address',
        description:
            'Return the E2B sandbox IP address for Git IP whitelisting.',
    })
    @ApiOkResponse({ description: 'E2B IP address' })
    public async getE2BIpAddress() {
        const ip = await this.codeBaseConfigService.getE2BIpAddress();
        return { ip };
    }
    //#endregion

    //#region Centralized config
    @Post('/centralized-config-sync')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        // The centralized config is the workspace's, not a repository's.
        checkWorkspacePermissions({
            action: Action.Update,
            resource: ResourceType.CodeReviewSettings,
        }),
    )
    @ApiOperation({
        summary: 'Run centralized config sync',
        description: 'Runs an on-demand centralized config sync for a team.',
    })
    @ApiCreatedResponse({
        schema: {
            type: 'object',
            properties: {
                success: { type: 'boolean', example: true },
                message: {
                    type: 'string',
                    example: 'Centralized config synced successfully',
                },
            },
        },
    })
    public async syncCentralizedConfig(
        @Body()
        body: {
            teamId: string;
        },
    ) {
        const organizationId = this.request?.user?.organization?.uuid;

        if (!organizationId) {
            throw new Error('Organization ID is missing from request');
        }

        this.requireTeam(body.teamId);

        // The web names no Git connection: the sync runs on the one the
        // workspace's config belongs to, reading only its repositories.
        const result = await this.centralizedConfigSyncUseCase.execute({
            organizationAndTeamData:
                await this.connectionScope.workspaceConfigScope({
                    organizationId,
                    teamId: body.teamId,
                }),
        });

        return result;
    }

    @Get('/centralized-config-download')
    @ApiQuery({ name: 'teamId', type: String, required: true })
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.CodeReviewSettings,
        }),
    )
    @ApiOperation({
        summary: 'Download centralized config ZIP',
        description:
            "Download a ZIP containing the team's centralized kodus-config.yml files (global, per-repo and per-directory) ready to be placed in the central config repository.",
    })
    @ApiOkResponse({ content: { 'application/zip': {} } })
    public async downloadCentralizedConfig(
        @Res() response: Response,
        @Query('teamId') teamId: string,
    ) {
        const organizationId = this.request?.user?.organization?.uuid;

        if (!organizationId) {
            throw new Error('Organization ID is missing from request');
        }

        // Only the repositories of the connection the workspace's config
        // belongs to, as a sync of that config would read them.
        const scoped = await this.connectionScope.workspaceConfigScope({
            organizationId,
            teamId,
        });
        const archive = await this.centralizedConfigDownloadZipUseCase.execute(
            this.request.user,
            teamId,
            await this.connectionScope.downloadScope(scoped),
        );

        response.set({
            'Content-Type': 'application/zip',
            'Content-Disposition':
                'attachment; filename=centralized-config.zip',
        });

        archive.on('error', (err) => {
            response.destroy(err);
        });
        archive.pipe(response);

        if (typeof (response as any).on === 'function') {
            await finished(response as any);
        }
        return;
    }

    @Post('/centralized-config-init')
    @UseGuards(PolicyGuard)
    @CheckPolicies(
        // The centralized config is the workspace's, not a repository's.
        checkWorkspacePermissions({
            action: Action.Create,
            resource: ResourceType.CodeReviewSettings,
        }),
    )
    @ApiOperation({
        summary: 'Initialize centralized config',
        description:
            'Initialize centralized configuration for a team by creating a PR with their current config.',
    })
    @ApiCreatedResponse({
        schema: {
            type: 'object',
            properties: {
                success: { type: 'boolean', example: true },
                message: {
                    type: 'string',
                    example: 'Centralized config initialized successfully',
                },
                prUrl: {
                    type: 'string',
                    example: 'https://github.com/foo/bar/pull/123',
                    nullable: true,
                },
            },
        },
    })
    public async initializeCentralizedConfig(
        @Body()
        body: {
            teamId: string;
            repository: {
                id: string;
                name: string;
            };
            syncOption: 'pr' | 'manual';
        },
    ) {
        const organizationId = this.request?.user?.organization?.uuid;

        if (!organizationId) {
            throw new Error('Organization ID is missing from request');
        }

        this.requireTeam(body.teamId);

        const result = await this.centralizedConfigInitUseCase.execute({
            user: this.request.user,
            organizationAndTeamData: {
                organizationId,
                teamId: body.teamId,
            },
            repository: body.repository,
            syncOption: body.syncOption,
        });

        return result;
    }
    //#endregion
}
