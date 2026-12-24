import { createLogger } from '@libs/core/log/logger';
import { ContextReferenceDetectionService } from '@libs/ai-engine/infrastructure/adapters/services/context/context-reference-detection.service';
import { Test, TestingModule } from '@nestjs/testing';
import { CODE_BASE_CONFIG_SERVICE_TOKEN } from '@libs/code-review/domain/contracts/CodeBaseConfigService.contract';
import { IConfigFileMeta } from '@libs/centralized-config/domain/contracts/CentralizedConfigService.contract';
import { ParametersKey } from '@libs/core/domain/enums';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { ConfigLevel } from '@libs/core/infrastructure/config/types/general/pullRequestMessages.type';
import { INTEGRATION_CONFIG_SERVICE_TOKEN } from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import { CreateOrUpdateParametersUseCase } from '@libs/organization/application/use-cases/parameters/create-or-update-use-case';
import { PARAMETERS_SERVICE_TOKEN } from '@libs/organization/domain/parameters/contracts/parameters.service.contract';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { DeleteRepositoryCodeReviewParameterUseCase } from '@libs/code-review/application/use-cases/configuration/delete-repository-code-review-parameter.use-case';
import { UpdateOrCreateCodeReviewParameterUseCase } from '@libs/code-review/application/use-cases/configuration/update-or-create-code-review-parameter-use-case';
import { CreateOrUpdatePullRequestMessagesUseCase } from '@libs/code-review/application/use-cases/pullRequestMessages/create-or-update-pull-request-messages.use-case';
import { PULL_REQUEST_MESSAGES_SERVICE_TOKEN } from '@libs/code-review/domain/pullRequestMessages/contracts/pullRequestMessages.service.contract';
import { CreateOrUpdateKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/create-or-update.use-case';
import { DeleteRuleInOrganizationByIdKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/delete-rule-in-organization-by-id.use-case';
import { KODY_RULES_SERVICE_TOKEN } from '@libs/kodyRules/domain/contracts/kodyRules.service.contract';
import * as yaml from 'js-yaml';
import { CentralizedConfigService } from '../centralized-config.service';

describe('CentralizedConfigService', () => {
    let service: CentralizedConfigService;
    let mockParametersService: any;
    let mockIntegrationConfigService: any;
    let mockCodeManagementService: any;
    let mockUpdateOrCreateCodeReviewParameterUseCase: any;
    let mockDeleteRepositoryCodeReviewParameterUseCase: any;
    let mockCreateOrUpdateParametersUseCase: any;
    let mockCreateOrUpdatePullRequestMessagesUseCase: any;
    let mockPullRequestMessagesService: any;
    let mockCodeBaseConfigService: any;
    let mockCreateOrUpdateKodyRulesUseCase: any;
    let mockDeleteRuleInOrganizationByIdKodyRulesUseCase: any;
    let mockKodyRulesService: any;

    const organizationAndTeamData: OrganizationAndTeamData = {
        organizationId: 'org-1',
        teamId: 'team-1',
    };

    const actor = {
        organizationId: 'org-1',
        source: 'sync' as const,
        userEmail: 'kody@kodus.io',
        userId: 'kody',
    };

    beforeEach(async () => {
        mockParametersService = {
            findByKey: jest.fn(),
            findOne: jest.fn(),
            findActiveByKeyInOrganization: jest.fn().mockResolvedValue([]),
        };
        mockParametersService.findByKey.mockResolvedValue({
            configValue: {
                enabled: true,
                repository: { name: 'central-repo', id: 'central-repo-id' },
            },
        });

        mockIntegrationConfigService = {
            findIntegrationConfigFormatted: jest.fn(),
        };

        mockCodeManagementService = {
            connectionServerKey: jest.fn(),
            getRepositoryTree: jest.fn(),
            getRepositoryContentFile: jest.fn(),
            getDefaultBranch: jest.fn(),
        };

        mockUpdateOrCreateCodeReviewParameterUseCase = {
            execute: jest.fn(),
        };

        mockDeleteRepositoryCodeReviewParameterUseCase = {
            execute: jest.fn(),
        };

        mockCreateOrUpdateParametersUseCase = {
            execute: jest.fn(),
        };

        mockCreateOrUpdatePullRequestMessagesUseCase = {
            execute: jest.fn(),
        };

        mockPullRequestMessagesService = {
            findOne: jest.fn(),
            find: jest.fn(),
            delete: jest.fn(),
        };

        mockCodeBaseConfigService = {
            getKodusConfigFile: jest.fn(),
            getDirectoryIdForPath: jest.fn(),
        };

        mockCreateOrUpdateKodyRulesUseCase = {
            execute: jest.fn(),
        };

        mockDeleteRuleInOrganizationByIdKodyRulesUseCase = {
            execute: jest.fn(),
        };

        mockKodyRulesService = {
            find: jest.fn(),
            findByOrganizationId: jest.fn(),
            updateRulesStatusByFilter: jest.fn(),
        };

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                CentralizedConfigService,
                {
                    provide: ContextReferenceDetectionService,
                    useValue: {
                        lastDetectionFailed: jest.fn().mockResolvedValue(false),
                    },
                },
                {
                    provide: PARAMETERS_SERVICE_TOKEN,
                    useValue: mockParametersService,
                },
                {
                    provide: INTEGRATION_CONFIG_SERVICE_TOKEN,
                    useValue: mockIntegrationConfigService,
                },
                {
                    provide: CodeManagementService,
                    useValue: mockCodeManagementService,
                },
                {
                    provide: UpdateOrCreateCodeReviewParameterUseCase,
                    useValue: mockUpdateOrCreateCodeReviewParameterUseCase,
                },
                {
                    provide: DeleteRepositoryCodeReviewParameterUseCase,
                    useValue: mockDeleteRepositoryCodeReviewParameterUseCase,
                },
                {
                    provide: CreateOrUpdateParametersUseCase,
                    useValue: mockCreateOrUpdateParametersUseCase,
                },
                {
                    provide: CreateOrUpdatePullRequestMessagesUseCase,
                    useValue: mockCreateOrUpdatePullRequestMessagesUseCase,
                },
                {
                    provide: PULL_REQUEST_MESSAGES_SERVICE_TOKEN,
                    useValue: mockPullRequestMessagesService,
                },
                {
                    provide: CODE_BASE_CONFIG_SERVICE_TOKEN,
                    useValue: mockCodeBaseConfigService,
                },
                {
                    provide: CreateOrUpdateKodyRulesUseCase,
                    useValue: mockCreateOrUpdateKodyRulesUseCase,
                },
                {
                    provide: DeleteRuleInOrganizationByIdKodyRulesUseCase,
                    useValue: mockDeleteRuleInOrganizationByIdKodyRulesUseCase,
                },
                {
                    provide: KODY_RULES_SERVICE_TOKEN,
                    useValue: mockKodyRulesService,
                },
            ],
        }).compile();

        service = module.get<CentralizedConfigService>(
            CentralizedConfigService,
        );

        // Mock the logger to avoid console output during tests
        jest.spyOn(createLogger(''), 'log').mockImplementation(() => {});
        jest.spyOn(createLogger(''), 'error').mockImplementation(() => {});
        jest.spyOn(createLogger(''), 'warn').mockImplementation(() => {});
    });

    describe('synchronizeConfigs', () => {
        /**
         * Discovery emits `directoryPaths` (plural) and stopped setting
         * `directoryPath`. Keying the config level off the singular spelling
         * sent every directory scope down the REPOSITORY branch, so the
         * directory's custom messages were written onto the repository —
         * overwriting the repository's own messages and never creating a
         * directory-level one.
         *
         * Reproduced end to end before writing this: two files, one with
         * `MSG-DO-REPO` and one with `MSG-DO-DIRETORIO`, produced a single
         * message at repository level carrying the directory's content.
         */
        it('writes a directory scope custom message at DIRECTORY level', async () => {
            const configFiles: IConfigFileMeta[] = [
                {
                    repositoryId: 'repo-1',
                    centralizedDirectoryPath: 'repo1/src',
                    // What discovery actually emits for a directory scope.
                    directoryPaths: ['/src'],
                } as any,
            ];

            mockIntegrationConfigService.findIntegrationConfigFormatted.mockResolvedValue(
                [{ id: 'repo-1', name: 'repo1', full_name: 'org/repo1' }],
            );
            mockCodeBaseConfigService.getDirectoryIdForPath.mockResolvedValue(
                'dir-1',
            );
            mockPullRequestMessagesService.findOne.mockResolvedValue(null);
            mockCodeBaseConfigService.getKodusConfigFile.mockResolvedValue({
                version: '2.0',
                customMessages: {
                    startReviewMessage: {
                        status: 'every_push',
                        content: 'MSG-DO-DIRETORIO',
                    },
                },
            });
            mockParametersService.findByKey.mockImplementation((key) => {
                if (key === ParametersKey.CENTRALIZED_CONFIG) {
                    return Promise.resolve({
                        configValue: {
                            enabled: true,
                            repository: { id: 'c-1', name: 'centralized' },
                        },
                    });
                }
                return Promise.resolve({ configValue: {} });
            });

            await service.synchronizeConfigs({
                organizationAndTeamData,
                configFiles,
                actor,
            });

            // Asserted on the payload directly: the use case takes three
            // arguments and `toHaveBeenCalledWith` matches arity too.
            const payload =
                mockCreateOrUpdatePullRequestMessagesUseCase.execute.mock
                    .calls[0][1];

            expect(payload).toEqual(
                expect.objectContaining({
                    configLevel: ConfigLevel.DIRECTORY,
                    repositoryId: 'repo-1',
                    directoryId: 'dir-1',
                }),
            );
        });

        it('should sync custom messages from centralized config', async () => {
            const configFiles: IConfigFileMeta[] = [
                {
                    repositoryId: 'repo-1',
                    centralizedDirectoryPath: 'repo1',
                    directoryPath: '/src',
                },
            ];

            const configFileWithCustomMessages = {
                version: '2.0',
                automatedReviewActive: true,
                customMessages: {
                    globalSettings: {
                        hideComments: false,
                        suggestionCopyPrompt: true,
                    },
                    startReviewMessage: {
                        status: 'every_push',
                        content: 'Custom start message',
                    },
                    endReviewMessage: {
                        status: 'every_push',
                        content: 'Custom end message',
                    },
                },
            };

            // Mock repository lookup
            mockIntegrationConfigService.findIntegrationConfigFormatted.mockResolvedValue(
                [{ id: 'repo-1', name: 'repo1', full_name: 'org/repo1' }],
            );

            // Mock directory ID resolution
            mockCodeBaseConfigService.getDirectoryIdForPath.mockResolvedValue(
                'dir-1',
            );

            // Mock existing parent configs (empty for this test)
            mockPullRequestMessagesService.findOne.mockResolvedValue(null);

            // Mock config file fetch
            mockCodeBaseConfigService.getKodusConfigFile.mockResolvedValue(
                configFileWithCustomMessages,
            );

            // Mock parameter operations - different mocks for different keys
            mockParametersService.findByKey.mockImplementation(
                (key, _orgAndTeamData) => {
                    if (key === ParametersKey.CENTRALIZED_CONFIG) {
                        return Promise.resolve({
                            configValue: {
                                enabled: true,
                                repository: {
                                    id: 'centralized-repo-1',
                                    name: 'centralized-repo',
                                },
                            },
                        });
                    }
                    if (key === ParametersKey.CODE_REVIEW_CONFIG) {
                        return Promise.resolve({
                            configValue: {},
                        });
                    }
                    return Promise.resolve({
                        configValue: {},
                    });
                },
            );

            mockUpdateOrCreateCodeReviewParameterUseCase.execute.mockResolvedValue(
                undefined,
            );

            const result = await service.synchronizeConfigs({
                organizationAndTeamData,
                configFiles,
                actor,
            });

            expect(result.success).toBe(true);
            expect(
                mockCreateOrUpdatePullRequestMessagesUseCase.execute,
            ).toHaveBeenCalledWith(
                {
                    uuid: 'kody',
                    email: 'kody@kodus.io',
                    organization: { uuid: 'org-1' },
                },
                {
                    organizationId: 'org-1',
                    configLevel: ConfigLevel.DIRECTORY,
                    repositoryId: 'repo-1',
                    directoryId: 'dir-1',
                    startReviewMessage: {
                        status: 'every_push',
                        content: 'Custom start message',
                    },
                    endReviewMessage: {
                        status: 'every_push',
                        content: 'Custom end message',
                    },
                    errorReviewMessage: {
                        status: 'off',
                        content: '',
                    },
                    globalSettings: {
                        hideComments: false,
                        suggestionCopyPrompt: true,
                    },
                },
                {
                    skipAuthorization: true,
                    skipCentralizedPr: true,
                },
            );

            // Verify customMessages are removed from the config stored in Postgres
            expect(
                mockUpdateOrCreateCodeReviewParameterUseCase.execute,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    configValue: expect.not.objectContaining({
                        customMessages: expect.anything(),
                    }),
                }),
            );
        });

        it('should handle global config custom messages', async () => {
            const configFiles: IConfigFileMeta[] = [{}]; // Global config

            const configFileWithCustomMessages = {
                version: '2.0',
                automatedReviewActive: true,
                customMessages: {
                    globalSettings: {
                        hideComments: true,
                        suggestionCopyPrompt: false,
                    },
                    startReviewMessage: {
                        status: 'only_when_opened',
                        content: 'Global start message',
                    },
                    endReviewMessage: {
                        status: 'off',
                        content: '',
                    },
                },
            };

            // Mock config file fetch
            mockCodeBaseConfigService.getKodusConfigFile.mockResolvedValue(
                configFileWithCustomMessages,
            );

            // Mock parameter operations - different mocks for different keys
            mockParametersService.findByKey.mockImplementation(
                (key, _orgAndTeamData) => {
                    if (key === ParametersKey.CENTRALIZED_CONFIG) {
                        return Promise.resolve({
                            configValue: {
                                enabled: true,
                                repository: {
                                    id: 'centralized-repo-1',
                                    name: 'centralized-repo',
                                },
                            },
                        });
                    }
                    if (key === ParametersKey.CODE_REVIEW_CONFIG) {
                        return Promise.resolve({
                            configValue: {},
                        });
                    }
                    return Promise.resolve({
                        configValue: {},
                    });
                },
            );

            mockUpdateOrCreateCodeReviewParameterUseCase.execute.mockResolvedValue(
                undefined,
            );

            const result = await service.synchronizeConfigs({
                organizationAndTeamData,
                configFiles,
                actor,
            });

            expect(result.success).toBe(true);
            expect(
                mockCreateOrUpdatePullRequestMessagesUseCase.execute,
            ).toHaveBeenCalledWith(
                expect.any(Object),
                {
                    organizationId: 'org-1',
                    configLevel: ConfigLevel.GLOBAL,
                    repositoryId: 'global',
                    directoryId: undefined,
                    startReviewMessage: {
                        status: 'only_when_opened',
                        content: 'Global start message',
                    },
                    endReviewMessage: {
                        status: 'off',
                        content: '',
                    },
                    errorReviewMessage: {
                        status: 'off',
                        content: '',
                    },
                    globalSettings: {
                        hideComments: true,
                        suggestionCopyPrompt: false,
                    },
                },
                {
                    skipAuthorization: true,
                    skipCentralizedPr: true,
                },
            );
        });

        it('should sync config file with only custom messages', async () => {
            const configFiles: IConfigFileMeta[] = [{}]; // Global config

            const configFileWithOnlyCustomMessages = {
                customMessages: {
                    globalSettings: {
                        hideComments: false,
                        suggestionCopyPrompt: true,
                    },
                    startReviewMessage: {
                        status: 'every_push',
                        content: 'Custom start message',
                    },
                    endReviewMessage: {
                        status: 'every_push',
                        content: 'Custom end message',
                    },
                },
            };

            // Mock config file fetch
            mockCodeBaseConfigService.getKodusConfigFile.mockResolvedValue(
                configFileWithOnlyCustomMessages,
            );

            // Mock parameter operations - different mocks for different keys
            mockParametersService.findByKey.mockImplementation(
                (key, _orgAndTeamData) => {
                    if (key === ParametersKey.CENTRALIZED_CONFIG) {
                        return Promise.resolve({
                            configValue: {
                                enabled: true,
                                repository: {
                                    id: 'centralized-repo-1',
                                    name: 'centralized-repo',
                                },
                            },
                        });
                    }
                    if (key === ParametersKey.CODE_REVIEW_CONFIG) {
                        return Promise.resolve({
                            configValue: {},
                        });
                    }
                    return Promise.resolve({
                        configValue: {},
                    });
                },
            );

            mockUpdateOrCreateCodeReviewParameterUseCase.execute.mockResolvedValue(
                undefined,
            );

            const result = await service.synchronizeConfigs({
                organizationAndTeamData,
                configFiles,
                actor,
            });

            expect(result.success).toBe(true);
            expect(
                mockCreateOrUpdatePullRequestMessagesUseCase.execute,
            ).toHaveBeenCalledWith(
                expect.any(Object),
                {
                    organizationId: 'org-1',
                    configLevel: ConfigLevel.GLOBAL,
                    repositoryId: 'global',
                    directoryId: undefined,
                    startReviewMessage: {
                        status: 'every_push',
                        content: 'Custom start message',
                    },
                    endReviewMessage: {
                        status: 'every_push',
                        content: 'Custom end message',
                    },
                    errorReviewMessage: {
                        status: 'off',
                        content: '',
                    },
                    globalSettings: {
                        hideComments: false,
                        suggestionCopyPrompt: true,
                    },
                },
                {
                    skipAuthorization: true,
                    skipCentralizedPr: true,
                },
            );

            // Verify that customMessages are removed and only an empty config is stored in Postgres
            expect(
                mockUpdateOrCreateCodeReviewParameterUseCase.execute,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    configValue: {},
                }),
            );
        });

        it('should skip custom messages sync when customMessages is not present', async () => {
            const configFiles: IConfigFileMeta[] = [{}];

            const configFileWithoutCustomMessages = {
                version: '2.0',
                automatedReviewActive: true,
            };

            // Mock config file fetch
            mockCodeBaseConfigService.getKodusConfigFile.mockResolvedValue(
                configFileWithoutCustomMessages,
            );

            // Mock parameter operations - different mocks for different keys
            mockParametersService.findByKey.mockImplementation(
                (key, _orgAndTeamData) => {
                    if (key === ParametersKey.CENTRALIZED_CONFIG) {
                        return Promise.resolve({
                            configValue: {
                                enabled: true,
                                repository: {
                                    id: 'centralized-repo-1',
                                    name: 'centralized-repo',
                                },
                            },
                        });
                    }
                    if (key === ParametersKey.CODE_REVIEW_CONFIG) {
                        return Promise.resolve({
                            configValue: {},
                        });
                    }
                    return Promise.resolve({
                        configValue: {},
                    });
                },
            );

            mockUpdateOrCreateCodeReviewParameterUseCase.execute.mockResolvedValue(
                undefined,
            );

            const result = await service.synchronizeConfigs({
                organizationAndTeamData,
                configFiles,
                actor,
            });

            expect(result.success).toBe(true);
            expect(
                mockCreateOrUpdatePullRequestMessagesUseCase.execute,
            ).not.toHaveBeenCalled();
        });

        it('should handle errors in custom messages sync gracefully', async () => {
            const configFiles: IConfigFileMeta[] = [{}];

            const configFileWithCustomMessages = {
                version: '2.0',
                automatedReviewActive: true,
                customMessages: {
                    globalSettings: {
                        hideComments: false,
                        suggestionCopyPrompt: true,
                    },
                    startReviewMessage: {
                        status: 'every_push',
                        content: 'Custom start message',
                    },
                    endReviewMessage: {
                        status: 'every_push',
                        content: 'Custom end message',
                    },
                },
            };

            // Mock config file fetch
            mockCodeBaseConfigService.getKodusConfigFile.mockResolvedValue(
                configFileWithCustomMessages,
            );

            // Mock parameter operations - different mocks for different keys
            mockParametersService.findByKey.mockImplementation(
                (key, _orgAndTeamData) => {
                    if (key === ParametersKey.CENTRALIZED_CONFIG) {
                        return Promise.resolve({
                            configValue: {
                                enabled: true,
                                repository: {
                                    id: 'centralized-repo-1',
                                    name: 'centralized-repo',
                                },
                            },
                        });
                    }
                    if (key === ParametersKey.CODE_REVIEW_CONFIG) {
                        return Promise.resolve({
                            configValue: {},
                        });
                    }
                    return Promise.resolve({
                        configValue: {},
                    });
                },
            );

            mockUpdateOrCreateCodeReviewParameterUseCase.execute.mockResolvedValue(
                undefined,
            );

            // Mock custom messages sync to fail
            mockCreateOrUpdatePullRequestMessagesUseCase.execute.mockRejectedValue(
                new Error('Custom messages sync failed'),
            );

            const result = await service.synchronizeConfigs({
                organizationAndTeamData,
                configFiles,
                actor,
            });

            // Should still succeed because custom messages errors don't fail the whole sync
            expect(result.success).toBe(true);
            expect(result.message).toBe(
                'Config files synchronized successfully',
            );
        });

        it('should create empty config placeholders for rule-only scopes', async () => {
            const configFiles: IConfigFileMeta[] = [
                {
                    repositoryId: 'repo-1',
                    directoryPath: '/src',
                    centralizedDirectoryPath: 'repo-1/src/.kody-rules/review',
                },
            ];

            mockCodeBaseConfigService.getKodusConfigFile.mockResolvedValue(
                null,
            );

            mockIntegrationConfigService.findIntegrationConfigFormatted.mockResolvedValue(
                [{ id: 'repo-1', name: 'repo-1', full_name: 'org/repo-1' }],
            );

            mockCodeBaseConfigService.getDirectoryIdForPath.mockResolvedValue(
                'dir-1',
            );

            mockPullRequestMessagesService.findOne.mockResolvedValue({
                uuid: 'message-1',
            });

            mockParametersService.findByKey.mockImplementation((key) => {
                if (key === ParametersKey.CENTRALIZED_CONFIG) {
                    return Promise.resolve({
                        configValue: {
                            enabled: true,
                            repository: {
                                id: 'centralized-repo-1',
                                name: 'centralized-repo',
                            },
                        },
                    });
                }

                if (key === ParametersKey.CODE_REVIEW_CONFIG) {
                    return Promise.resolve({
                        configValue: {},
                    });
                }

                return Promise.resolve({
                    configValue: {},
                });
            });

            mockUpdateOrCreateCodeReviewParameterUseCase.execute.mockResolvedValue(
                undefined,
            );

            const result = await service.synchronizeConfigs({
                organizationAndTeamData,
                configFiles,
                actor,
            });

            expect(result.success).toBe(true);
            expect(
                mockUpdateOrCreateCodeReviewParameterUseCase.execute,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    configValue: {},
                    repositoryId: 'repo-1',
                    directoryPath: '/src',
                }),
            );
            expect(
                mockCreateOrUpdatePullRequestMessagesUseCase.execute,
            ).not.toHaveBeenCalled();
            expect(mockPullRequestMessagesService.delete).toHaveBeenCalledWith(
                'message-1',
            );
        });
    });

    describe('removeStaleConfigs', () => {
        it('should remove stale custom messages even when regular config does not change', async () => {
            // Non-empty discovery (a repo scope) so the #1518 empty-discovery
            // guard does not trigger; the GLOBAL message is stale because a
            // previous sync owned a global config file that is gone now.
            const configFiles: IConfigFileMeta[] = [
                { repositoryId: 'repo-1' } as any,
            ];

            const codeReviewConfig = {
                configValue: {
                    configs: {},
                    repositories: [],
                },
            };

            mockParametersService.findByKey.mockImplementation((key) => {
                if (key === ParametersKey.CODE_REVIEW_CONFIG) {
                    return Promise.resolve(codeReviewConfig);
                }

                if (key === ParametersKey.CENTRALIZED_CONFIG) {
                    // Ownership is what makes this a removal rather than a
                    // message the centralized config simply never managed.
                    return Promise.resolve({
                        configValue: { managedGlobalConfig: true },
                    });
                }

                return Promise.resolve({ configValue: {} });
            });

            mockIntegrationConfigService.findIntegrationConfigFormatted.mockResolvedValue(
                [],
            );

            mockPullRequestMessagesService.find.mockResolvedValue([
                {
                    uuid: 'global-message-1',
                    configLevel: ConfigLevel.GLOBAL,
                },
            ]);

            const result = await service.removeStaleConfigs({
                organizationAndTeamData,
                configFiles,
                actor,
            });

            expect(result.success).toBe(true);
            expect(result.message).toBe('No stale configs to remove');
            expect(mockPullRequestMessagesService.delete).toHaveBeenCalledWith(
                'global-message-1',
            );
            // The code review config itself must not be rewritten. Sync does
            // record its managed-repository baseline (#1579), but that lives
            // under CENTRALIZED_CONFIG — a different key.
            expect(
                mockCreateOrUpdateParametersUseCase.execute,
            ).not.toHaveBeenCalledWith(
                ParametersKey.CODE_REVIEW_CONFIG,
                expect.anything(),
                expect.anything(),
            );
        });

        it('should NOT remove a global custom message it never owned', async () => {
            // Same discovery as above, one difference: no previous sync ever
            // owned a global `kodus-config.yml`. The message was authored in
            // the UI and the centralized config has no claim on it.
            const configFiles: IConfigFileMeta[] = [
                { repositoryId: 'repo-1' } as any,
            ];

            mockParametersService.findByKey.mockImplementation((key) => {
                if (key === ParametersKey.CODE_REVIEW_CONFIG) {
                    return Promise.resolve({
                        configValue: { configs: {}, repositories: [] },
                    });
                }

                return Promise.resolve({ configValue: {} });
            });

            mockIntegrationConfigService.findIntegrationConfigFormatted.mockResolvedValue(
                [],
            );

            mockPullRequestMessagesService.find.mockResolvedValue([
                { uuid: 'global-message-1', configLevel: ConfigLevel.GLOBAL },
            ]);

            const result = await service.removeStaleConfigs({
                organizationAndTeamData,
                configFiles,
                actor,
            });

            expect(result.success).toBe(true);
            expect(
                mockPullRequestMessagesService.delete,
            ).not.toHaveBeenCalled();
        });
    });

    // ---------------------------------------------------------------------
    // Issue #1518 — empty/failed discovery must NOT wipe data. A read failure
    // (repositories mapping unavailable, tree read failed) yields the same
    // empty result as a genuinely empty repo, and the non-transactional
    // reconcile then deleted every rule and reset the org's global config
    // (default model / BYOK) plus custom messages. These assert the SAFE
    // post-guard behavior and are the regression coverage for the fix.
    // ---------------------------------------------------------------------
    describe('#1518 empty-discovery wipe guard', () => {
        it('discoverKodyRulesFiles THROWS (not []) when the repositories mapping cannot be loaded', async () => {
            mockCodeManagementService.getRepositoryTree.mockResolvedValue([
                { type: 'file', path: 'my-repo/.kody-rules/review/a.yml' },
            ]);
            // Transient integration-config read failure → null (a FAILURE, not
            // "zero files"). Must surface so the sync aborts before deletion.
            mockIntegrationConfigService.findIntegrationConfigFormatted.mockResolvedValue(
                null,
            );

            await expect(
                service.discoverKodyRulesFiles({
                    organizationAndTeamData,
                    repository: { name: 'config-repo', id: 'repo-1' },
                }),
            ).rejects.toThrow();
        });

        it('discoverConfigFiles THROWS (not []) when the repositories mapping cannot be loaded', async () => {
            // Twin of discoverKodyRulesFiles — both go through scanRepositoryTree,
            // and both feed removeStale*, so both must fail loudly on a read error.
            mockCodeManagementService.getRepositoryTree.mockResolvedValue([
                { type: 'file', path: 'my-repo/kodus-config.yml' },
            ]);
            mockIntegrationConfigService.findIntegrationConfigFormatted.mockResolvedValue(
                null,
            );

            await expect(
                service.discoverConfigFiles({
                    organizationAndTeamData,
                    repository: { name: 'config-repo', id: 'repo-1' },
                }),
            ).rejects.toThrow();
        });

        it('discoverConfigFiles resolves repositories whose stored name contains a slash (GitLab)', async () => {
            mockCodeManagementService.getRepositoryTree.mockResolvedValue([
                { type: 'file', path: 'acme/my-repo/kodus-config.yml' },
                {
                    type: 'file',
                    path: 'acme/platform/api/kodus-config.yml',
                },
                {
                    type: 'file',
                    path: 'acme/my-repo/src%2Fapi/kodus-config.yml',
                },
            ]);
            mockIntegrationConfigService.findIntegrationConfigFormatted.mockResolvedValue(
                [
                    {
                        id: 'r-1',
                        name: 'acme/my-repo',
                        full_name: 'acme/my-repo',
                    },
                    {
                        id: 'r-2',
                        name: 'acme/platform/api',
                        full_name: 'acme/platform/api',
                    },
                ],
            );

            const discovered = await service.discoverConfigFiles({
                organizationAndTeamData,
                repository: { name: 'config-repo', id: 'repo-1' },
            });

            expect(
                discovered.map((d) => [
                    d.repositoryId,
                    d.centralizedDirectoryPath,
                    d.directoryPaths,
                ]),
            ).toEqual(
                expect.arrayContaining([
                    ['r-1', 'acme/my-repo', undefined],
                    ['r-2', 'acme/platform/api', undefined],
                    ['r-1', 'acme/my-repo/src%2Fapi', ['/src/api']],
                ]),
            );
            expect(discovered).toHaveLength(3);
        });

        // H5 — a `kodus-config.yml` more than one level below the repository
        // folder is dropped by discovery with nothing but a log line. Executed
        // rather than assumed: this is what a user who hand-writes
        // `my-repo/src/api/kodus-config.yml` actually gets. Not a data-loss
        // bug — the file is ignored, not acted on — but the silence is the
        // problem, and any change to it is a product decision.
        it('discoverConfigFiles silently ignores a nested path deeper than one level', async () => {
            mockCodeManagementService.getRepositoryTree.mockResolvedValue([
                { type: 'file', path: 'my-repo/kodus-config.yml' },
                { type: 'file', path: 'my-repo/src/api/kodus-config.yml' },
            ]);
            mockIntegrationConfigService.findIntegrationConfigFormatted.mockResolvedValue(
                [{ id: 'r-1', name: 'my-repo', full_name: 'acme/my-repo' }],
            );

            const discovered = await service.discoverConfigFiles({
                organizationAndTeamData,
                repository: { name: 'config-repo', id: 'repo-1' },
            });

            // Only the repository-level file survives; the nested one is gone
            // and the caller has no way to know it existed.
            expect(discovered).toHaveLength(1);
            expect(discovered[0]).toEqual(
                expect.objectContaining({ repositoryId: 'r-1' }),
            );
            expect(discovered[0].directoryPaths).toBeUndefined();
        });

        it('removeStaleKodyRules does NOT delete centralized rules when discovery is empty', async () => {
            const ruleFiles: any[] = []; // empty discovery

            mockKodyRulesService.findByOrganizationId.mockResolvedValue({
                toJson: () => ({
                    rules: [
                        {
                            uuid: 'r1',
                            title: 'A',
                            centralizedConfig: {
                                path: '.kody-rules/review/a.yml',
                            },
                        },
                        {
                            uuid: 'r2',
                            title: 'B',
                            centralizedConfig: {
                                path: '.kody-rules/review/b.yml',
                            },
                        },
                    ],
                }),
            });

            const result = await service.removeStaleKodyRules({
                organizationAndTeamData,
                ruleFiles,
                actor,
            });

            expect(result.success).toBe(true);
            expect(result.removedRuleCount).toBe(0);
            expect(
                mockDeleteRuleInOrganizationByIdKodyRulesUseCase.execute,
            ).not.toHaveBeenCalled();
        });

        it('removeStaleConfigs does NOT reset global config / delete repo configs / delete messages when discovery is empty', async () => {
            const configFiles: IConfigFileMeta[] = []; // empty discovery

            const codeReviewConfig = {
                configValue: {
                    // org-wide defaults: LLM provider + model + BYOK reference
                    configs: {
                        llmProvider: 'openai_byok',
                        byokConfig: { apiKey: 'sk-live-secret' },
                    },
                    repositories: [
                        {
                            id: 'repo-1',
                            isSelected: true,
                            configs: { reviewOptions: { security: true } },
                            directories: [],
                        },
                    ],
                },
            };

            mockParametersService.findByKey.mockImplementation((key: any) =>
                key === ParametersKey.CODE_REVIEW_CONFIG
                    ? Promise.resolve(codeReviewConfig)
                    : Promise.resolve({ configValue: {} }),
            );
            mockPullRequestMessagesService.find.mockResolvedValue([
                { uuid: 'global-message-1', configLevel: ConfigLevel.GLOBAL },
            ]);

            const result = await service.removeStaleConfigs({
                organizationAndTeamData,
                configFiles,
                actor,
            });

            expect(result.success).toBe(true);
            // None of the destructive paths may fire on empty discovery.
            expect(
                mockCreateOrUpdateParametersUseCase.execute,
            ).not.toHaveBeenCalled();
            expect(
                mockDeleteRepositoryCodeReviewParameterUseCase.execute,
            ).not.toHaveBeenCalled();
            expect(
                mockPullRequestMessagesService.delete,
            ).not.toHaveBeenCalled();
        });

        /**
         * Sync ignores the previous database row and deletes a key the file
         * does not contain. Rejecting a non-boolean must not take a stored
         * opt-out with it. Omitting the key still deletes it.
         */
        describe('rejected conversation.implicitReplies', () => {
            const repoFile: IConfigFileMeta[] = [
                {
                    repositoryId: 'repo-1',
                    centralizedDirectoryPath: 'repo1',
                },
            ];

            function mockStored(configValue: Record<string, unknown>) {
                mockParametersService.findByKey.mockImplementation(
                    (key: string) => {
                        if (key === ParametersKey.CENTRALIZED_CONFIG) {
                            return Promise.resolve({
                                configValue: {
                                    enabled: true,
                                    repository: {
                                        id: 'c-1',
                                        name: 'centralized',
                                    },
                                },
                            });
                        }
                        if (key === ParametersKey.CODE_REVIEW_CONFIG) {
                            return Promise.resolve({ configValue });
                        }
                        return Promise.resolve({ configValue: {} });
                    },
                );
            }

            function savedConfig() {
                return mockUpdateOrCreateCodeReviewParameterUseCase.execute.mock
                    .calls[0][0].configValue;
            }

            it('keeps the stored repository opt-out when the file value is rejected', async () => {
                mockStored({
                    configs: {},
                    repositories: [
                        {
                            id: 'repo-1',
                            configs: {
                                conversation: { implicitReplies: false },
                            },
                        },
                    ],
                });
                mockCodeBaseConfigService.getKodusConfigFile.mockImplementation(
                    async (params: {
                        onRejectedImplicitReplies?: () => void;
                    }) => {
                        params.onRejectedImplicitReplies?.();
                        return {
                            automatedReviewActive: false,
                            conversation: {},
                        };
                    },
                );

                await service.synchronizeConfigs({
                    organizationAndTeamData,
                    configFiles: repoFile,
                    actor,
                });

                expect(savedConfig()).toEqual({
                    automatedReviewActive: false,
                    conversation: { implicitReplies: false },
                });
            });

            it('still deletes the opt-out when the file omits the key', async () => {
                mockStored({
                    configs: {},
                    repositories: [
                        {
                            id: 'repo-1',
                            configs: {
                                conversation: { implicitReplies: false },
                            },
                        },
                    ],
                });
                mockCodeBaseConfigService.getKodusConfigFile.mockResolvedValue({
                    automatedReviewActive: false,
                });

                await service.synchronizeConfigs({
                    organizationAndTeamData,
                    configFiles: repoFile,
                    actor,
                });

                expect(savedConfig()).toEqual({
                    automatedReviewActive: false,
                });
            });

            it('does not copy a stored non-boolean', async () => {
                mockStored({
                    configs: {},
                    repositories: [
                        {
                            id: 'repo-1',
                            configs: {
                                conversation: { implicitReplies: 'false' },
                            },
                        },
                    ],
                });
                mockCodeBaseConfigService.getKodusConfigFile.mockImplementation(
                    async (params: {
                        onRejectedImplicitReplies?: () => void;
                    }) => {
                        params.onRejectedImplicitReplies?.();
                        return {
                            automatedReviewActive: false,
                            conversation: {},
                        };
                    },
                );

                await service.synchronizeConfigs({
                    organizationAndTeamData,
                    configFiles: repoFile,
                    actor,
                });

                expect(savedConfig()).toEqual({
                    automatedReviewActive: false,
                    conversation: {},
                });
            });

            it('keeps the opt-out when the directory group has the same paths', async () => {
                mockStored({
                    configs: { conversation: { implicitReplies: true } },
                    repositories: [
                        {
                            id: 'repo-1',
                            configs: {
                                conversation: { implicitReplies: true },
                            },
                            directories: [
                                {
                                    id: 'dir-1',
                                    folders: [
                                        { id: 'f1', name: 'src', path: '/src' },
                                        { id: 'f2', name: 'lib', path: '/lib' },
                                    ],
                                    configs: {
                                        conversation: {
                                            implicitReplies: false,
                                        },
                                    },
                                },
                            ],
                        },
                    ],
                });
                mockCodeBaseConfigService.getKodusConfigFile.mockImplementation(
                    async (params: {
                        onRejectedImplicitReplies?: () => void;
                    }) => {
                        params.onRejectedImplicitReplies?.();
                        return {
                            automatedReviewActive: false,
                            conversation: {},
                        };
                    },
                );

                await service.synchronizeConfigs({
                    organizationAndTeamData,
                    configFiles: [
                        {
                            repositoryId: 'repo-1',
                            centralizedDirectoryPath: 'repo1/src',
                            directoryPaths: ['/src', '/lib'],
                        },
                    ],
                    actor,
                });

                expect(savedConfig()).toEqual({
                    automatedReviewActive: false,
                    conversation: { implicitReplies: false },
                });
            });

            it('does not invent a value when matching directories disagree', async () => {
                mockStored({
                    configs: {},
                    repositories: [
                        {
                            id: 'repo-1',
                            configs: {
                                conversation: { implicitReplies: false },
                            },
                            directories: [
                                {
                                    id: 'dir-1',
                                    folders: [
                                        { id: 'f1', name: 'src', path: '/src' },
                                    ],
                                    configs: {
                                        conversation: {
                                            implicitReplies: false,
                                        },
                                    },
                                },
                                {
                                    id: 'dir-2',
                                    folders: [
                                        { id: 'f2', name: 'lib', path: '/lib' },
                                    ],
                                    configs: {
                                        conversation: { implicitReplies: true },
                                    },
                                },
                            ],
                        },
                    ],
                });
                mockCodeBaseConfigService.getKodusConfigFile.mockImplementation(
                    async (params: {
                        onRejectedImplicitReplies?: () => void;
                    }) => {
                        params.onRejectedImplicitReplies?.();
                        return {
                            automatedReviewActive: false,
                            conversation: {},
                        };
                    },
                );

                await service.synchronizeConfigs({
                    organizationAndTeamData,
                    configFiles: [
                        {
                            repositoryId: 'repo-1',
                            centralizedDirectoryPath: 'repo1/src',
                            directoryPaths: ['/src', '/lib'],
                        },
                    ],
                    actor,
                });

                expect(savedConfig()).toEqual({
                    automatedReviewActive: false,
                    conversation: {},
                });
            });

            it('does not copy a smaller group onto paths the file adds', async () => {
                mockStored({
                    configs: {},
                    repositories: [
                        {
                            id: 'repo-1',
                            configs: {},
                            directories: [
                                {
                                    id: 'dir-1',
                                    folders: [
                                        { id: 'f1', name: 'src', path: '/src' },
                                    ],
                                    configs: {
                                        conversation: {
                                            implicitReplies: false,
                                        },
                                    },
                                },
                            ],
                        },
                    ],
                });
                mockCodeBaseConfigService.getKodusConfigFile.mockImplementation(
                    async (params: {
                        onRejectedImplicitReplies?: () => void;
                    }) => {
                        params.onRejectedImplicitReplies?.();
                        return {
                            automatedReviewActive: false,
                            conversation: {},
                        };
                    },
                );

                await service.synchronizeConfigs({
                    organizationAndTeamData,
                    configFiles: [
                        {
                            repositoryId: 'repo-1',
                            centralizedDirectoryPath: 'repo1/src',
                            directoryPaths: ['/src', '/lib'],
                        },
                    ],
                    actor,
                });

                expect(savedConfig()).toEqual({
                    automatedReviewActive: false,
                    conversation: {},
                });
            });

            it('uses the group whose paths equal the file, not one that overlaps', async () => {
                mockStored({
                    configs: {},
                    repositories: [
                        {
                            id: 'repo-1',
                            configs: {},
                            directories: [
                                {
                                    id: 'dir-1',
                                    folders: [
                                        { id: 'f1', name: 'src', path: '/src' },
                                    ],
                                    configs: {
                                        conversation: {
                                            implicitReplies: false,
                                        },
                                    },
                                },
                                {
                                    id: 'dir-2',
                                    folders: [
                                        { id: 'f2', name: 'src', path: '/src' },
                                        { id: 'f3', name: 'lib', path: '/lib' },
                                    ],
                                    configs: {
                                        conversation: { implicitReplies: true },
                                    },
                                },
                            ],
                        },
                    ],
                });
                mockCodeBaseConfigService.getKodusConfigFile.mockImplementation(
                    async (params: {
                        onRejectedImplicitReplies?: () => void;
                    }) => {
                        params.onRejectedImplicitReplies?.();
                        return {
                            automatedReviewActive: false,
                            conversation: {},
                        };
                    },
                );

                await service.synchronizeConfigs({
                    organizationAndTeamData,
                    configFiles: [
                        {
                            repositoryId: 'repo-1',
                            centralizedDirectoryPath: 'repo1/src',
                            directoryPaths: ['/src', '/lib'],
                        },
                    ],
                    actor,
                });

                expect(savedConfig()).toEqual({
                    automatedReviewActive: false,
                    conversation: { implicitReplies: true },
                });
            });
        });
    });

    // Backfill for the four methods that had no direct unit test — the gap
    // that let #1518 through (methods only exercised via mocks in the use-case
    // spec, never their own logic).
    describe('untested method coverage', () => {
        describe('validateCentralizedConfig', () => {
            it('fails when centralized config is not enabled', async () => {
                mockParametersService.findByKey.mockResolvedValue({
                    configValue: { enabled: false },
                });
                const r = await service.validateCentralizedConfig({
                    organizationAndTeamData,
                });
                expect(r.success).toBe(false);
                expect(r.message).toContain('not enabled');
            });

            it('fails when enabled but no repository is configured', async () => {
                mockParametersService.findByKey.mockResolvedValue({
                    configValue: { enabled: true, repository: {} },
                });
                const r = await service.validateCentralizedConfig({
                    organizationAndTeamData,
                });
                expect(r.success).toBe(false);
                expect(r.message).toContain('no repository');
            });

            it('succeeds when enabled and a repository is configured', async () => {
                mockParametersService.findByKey.mockResolvedValue({
                    configValue: {
                        enabled: true,
                        repository: { id: 'r1', name: 'kodus' },
                    },
                });
                const r = await service.validateCentralizedConfig({
                    organizationAndTeamData,
                });
                expect(r.success).toBe(true);
            });
        });

        describe('getCentralizedConfigRepository', () => {
            it('throws when no repository is configured', async () => {
                mockParametersService.findByKey.mockResolvedValue({
                    configValue: {},
                });
                await expect(
                    service.getCentralizedConfigRepository(
                        organizationAndTeamData,
                    ),
                ).rejects.toThrow(
                    'Centralized config repository not configured',
                );
            });
        });

        describe('fetchConfigFile', () => {
            it('returns null (does not throw) when the read fails', async () => {
                mockCodeBaseConfigService.getKodusConfigFile.mockRejectedValue(
                    new Error('boom'),
                );
                const file = await service.fetchConfigFile({
                    organizationAndTeamData,
                    repository: { name: 'r', id: 'r1' },
                });
                expect(file).toBeNull();
            });
        });

        describe('fetchKodyRuleFile', () => {
            it('returns null when the file has no content', async () => {
                mockCodeManagementService.getDefaultBranch.mockResolvedValue(
                    'main',
                );
                mockCodeManagementService.getRepositoryContentFile.mockResolvedValue(
                    { data: {} },
                );
                const rule = await service.fetchKodyRuleFile({
                    organizationAndTeamData,
                    repository: { name: 'r', id: 'r1' },
                    filePath: '.kody-rules/review/a.yml',
                });
                expect(rule).toBeNull();
            });

            it('decodes and parses a base64 YAML rule file', async () => {
                mockCodeManagementService.getDefaultBranch.mockResolvedValue(
                    'main',
                );
                const yamlContent = 'title: My rule\nrule: do the thing\n';
                mockCodeManagementService.getRepositoryContentFile.mockResolvedValue(
                    {
                        data: {
                            content: Buffer.from(yamlContent, 'utf-8').toString(
                                'base64',
                            ),
                            encoding: 'base64',
                        },
                    },
                );
                const rule = await service.fetchKodyRuleFile({
                    organizationAndTeamData,
                    repository: { name: 'r', id: 'r1' },
                    filePath: '.kody-rules/review/a.yml',
                });
                expect(rule).toMatchObject({ title: 'My rule' });
            });
        });
    });

    describe('discoverKodyRulesFiles', () => {
        it('resolves Kody rules of repositories whose stored name contains a slash (GitLab)', async () => {
            mockCodeManagementService.getRepositoryTree.mockResolvedValue([
                {
                    path: 'acme/platform/api/.kody-rules/review/a.yml',
                    type: 'file' as const,
                },
                {
                    path: 'acme/platform/api/src%2Fv1/.kody-rules/review/b.yml',
                    type: 'file' as const,
                },
            ]);
            mockIntegrationConfigService.findIntegrationConfigFormatted.mockResolvedValue(
                [
                    {
                        id: 'r-2',
                        name: 'acme/platform/api',
                        full_name: 'acme/platform/api',
                    },
                ],
            );

            const result = await service.discoverKodyRulesFiles({
                organizationAndTeamData,
                repository: { name: 'central-repo', id: 'central-repo-id' },
            });

            expect(
                result.map((r) => [
                    r.repositoryId,
                    r.centralizedDirectoryPath,
                    r.directoryPaths,
                ]),
            ).toEqual(
                expect.arrayContaining([
                    ['r-2', 'acme/platform/api/.kody-rules/review', undefined],
                    [
                        'r-2',
                        'acme/platform/api/src%2Fv1/.kody-rules/review',
                        ['/src/v1'],
                    ],
                ]),
            );
            expect(result).toHaveLength(2);
        });

        it('should discover Kody rule files from centralized repository', async () => {
            const mockRepoTree = [
                {
                    path: 'kodus-config.yml',
                    type: 'file' as const,
                },
                {
                    path: '.kody-rules/memories/logging.yml',
                    type: 'file' as const,
                },
                {
                    path: '.kody-rules/review/security.yml',
                    type: 'file' as const,
                },
                {
                    path: 'org-a/.kody-rules/memories/auth.yml',
                    type: 'file' as const,
                },
                {
                    path: 'org-a/services%2Fapi/.kody-rules/review/api.yml',
                    type: 'file' as const,
                },
            ];

            mockCodeManagementService.getRepositoryTree.mockResolvedValue(
                mockRepoTree,
            );

            mockIntegrationConfigService.findIntegrationConfigFormatted.mockResolvedValue(
                [{ id: 'org-a-id', name: 'org-a', full_name: 'org-a' }],
            );

            const result = await service.discoverKodyRulesFiles({
                organizationAndTeamData,
                repository: { name: 'central-repo', id: 'central-repo-id' },
            });

            expect(result).toHaveLength(4);
            expect(result).toEqual(
                expect.arrayContaining([
                    {
                        centralizedDirectoryPath: '.kody-rules/memories',
                        repositoryId: undefined,
                        directoryPath: undefined,
                        directoryPaths: undefined,
                        ruleType: 'memory' as any,
                        ruleFilePath: '.kody-rules/memories/logging.yml',
                        path: '.kody-rules/memories/logging.yml',
                    },
                    {
                        centralizedDirectoryPath: '.kody-rules/review',
                        repositoryId: undefined,
                        directoryPath: undefined,
                        directoryPaths: undefined,
                        ruleType: 'standard' as any,
                        ruleFilePath: '.kody-rules/review/security.yml',
                        path: '.kody-rules/review/security.yml',
                    },
                    {
                        centralizedDirectoryPath: 'org-a/.kody-rules/memories',
                        repositoryId: 'org-a-id',
                        directoryPath: undefined,
                        directoryPaths: undefined,
                        ruleType: 'memory' as any,
                        ruleFilePath: 'org-a/.kody-rules/memories/auth.yml',
                        path: 'org-a/.kody-rules/memories/auth.yml',
                    },
                    {
                        centralizedDirectoryPath:
                            'org-a/services%2Fapi/.kody-rules/review',
                        repositoryId: 'org-a-id',
                        directoryPath: '/services/api',
                        directoryPaths: ['/services/api'],
                        ruleType: 'standard' as any,
                        ruleFilePath:
                            'org-a/services%2Fapi/.kody-rules/review/api.yml',
                        path: 'org-a/services%2Fapi/.kody-rules/review/api.yml',
                    },
                ]),
            );
        });

        it('should exclude files not in .kody-rules directories', async () => {
            const mockRepoTree = [
                {
                    path: 'kodus-config.yml',
                    type: 'file' as const,
                },
                {
                    path: 'rules.yml',
                    type: 'file' as const,
                },
                {
                    path: '.kody-rules/memories/logging.yml',
                    type: 'file' as const,
                },
            ];

            mockCodeManagementService.getRepositoryTree.mockResolvedValue(
                mockRepoTree,
            );

            mockIntegrationConfigService.findIntegrationConfigFormatted.mockResolvedValue(
                [],
            );

            const result = await service.discoverKodyRulesFiles({
                organizationAndTeamData,
                repository: { name: 'central-repo', id: 'central-repo-id' },
            });

            expect(result).toHaveLength(1);
            expect(result[0].ruleFilePath).toBe(
                '.kody-rules/memories/logging.yml',
            );
        });
    });

    describe('synchronizeKodyRules', () => {
        it('should synchronize Kody rules successfully', async () => {
            const ruleFiles: any[] = [
                {
                    centralizedDirectoryPath: '.kody-rules/memories',
                    repositoryId: undefined,
                    directoryPath: undefined,
                    ruleType: 'memory' as any,
                    ruleFilePath: '.kody-rules/memories/logging.yml',
                    path: '.kody-rules/memories/logging.yml',
                },
            ];

            const mockRuleContent = {
                title: 'Logging Rule',
                rule: 'Use structured logging',
                examples: [
                    { snippet: 'console.log("test")', isCorrect: false },
                ],
                inheritance: { inheritable: true, exclude: [], include: [] },
            };

            mockCodeManagementService.getRepositoryTree.mockResolvedValue([]);
            mockCodeManagementService.getDefaultBranch.mockResolvedValue(
                'main',
            );
            mockCodeManagementService.getRepositoryContentFile.mockResolvedValue(
                {
                    data: {
                        content: Buffer.from(
                            yaml.dump(mockRuleContent),
                        ).toString('base64'),
                        encoding: 'base64',
                    },
                },
            );

            mockParametersService.findByKey.mockResolvedValue({
                configValue: {
                    repository: { name: 'central-repo', id: 'central-repo-id' },
                },
            });

            mockIntegrationConfigService.findIntegrationConfigFormatted.mockResolvedValue(
                [],
            );
            mockKodyRulesService.findByOrganizationId.mockResolvedValue({
                rules: [],
            });
            mockCreateOrUpdateKodyRulesUseCase.execute.mockResolvedValue({
                uuid: 'rule-uuid',
            });

            const result = await service.synchronizeKodyRules({
                organizationAndTeamData,
                ruleFiles,
                actor,
            });

            expect(result.success).toBe(true);
            expect(result.message).toContain(
                'Kody rules synchronized successfully',
            );
            expect(result.syncedRuleCount).toBe(1);
            expect(
                mockCreateOrUpdateKodyRulesUseCase.execute,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    title: 'Logging Rule',
                    rule: 'Use structured logging',
                    type: 'memory',
                    status: 'active',
                    repositoryId: 'global',
                    centralizedConfig: {
                        path: '.kody-rules/memories/logging.yml',
                        status: 'synced',
                        sourceRepositoryId: 'central-repo-id',
                    },
                }),
                'org-1',
                expect.any(Object),
                true,
                'team-1',
            );
        });

        it('should update existing pending rule when sourcePath matches', async () => {
            const ruleFiles: any[] = [
                {
                    centralizedDirectoryPath: '.kody-rules/review',
                    repositoryId: undefined,
                    directoryPath: undefined,
                    ruleType: 'standard' as any,
                    ruleFilePath: '.kody-rules/review/security.yml',
                    path: '.kody-rules/review/security.yml',
                },
            ];

            const mockRuleContent = {
                title: 'Security Rule',
                rule: 'Never expose secrets',
                examples: [],
                inheritance: { inheritable: true, exclude: [], include: [] },
            };

            mockCodeManagementService.getRepositoryTree.mockResolvedValue([]);
            mockCodeManagementService.getDefaultBranch.mockResolvedValue(
                'main',
            );
            mockCodeManagementService.getRepositoryContentFile.mockResolvedValue(
                {
                    data: {
                        content: Buffer.from(
                            yaml.dump(mockRuleContent),
                        ).toString('base64'),
                        encoding: 'base64',
                    },
                },
            );

            mockParametersService.findByKey.mockResolvedValue({
                configValue: {
                    repository: { name: 'central-repo', id: 'central-repo-id' },
                },
            });

            mockIntegrationConfigService.findIntegrationConfigFormatted.mockResolvedValue(
                [],
            );
            mockKodyRulesService.findByOrganizationId.mockResolvedValue({
                rules: [
                    {
                        uuid: 'pending-rule-uuid',
                        status: 'pending',
                        origin: 'past_reviews',
                        centralizedConfig: {
                            path: '.kody-rules/review/security.yml',
                            status: 'pending_edit',
                        },
                    },
                ],
            });
            mockCreateOrUpdateKodyRulesUseCase.execute.mockResolvedValue({
                uuid: 'pending-rule-uuid',
            });

            const result = await service.synchronizeKodyRules({
                organizationAndTeamData,
                ruleFiles,
                actor,
            });

            expect(result.success).toBe(true);
            // Sync must NOT auto-approve a rule that is awaiting approval, and
            // must not reclassify its origin — otherwise merging the
            // centralized-config PR silently approves every pending rule.
            expect(
                mockCreateOrUpdateKodyRulesUseCase.execute,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    uuid: 'pending-rule-uuid',
                    centralizedConfig: {
                        path: '.kody-rules/review/security.yml',
                        status: 'synced',
                        sourceRepositoryId: 'central-repo-id',
                    },
                    status: 'pending',
                    origin: 'past_reviews',
                }),
                'org-1',
                expect.any(Object),
                true,
                'team-1',
            );
        });

        it('should NOT resurrect a rejected rule when sourcePath matches', async () => {
            const ruleFiles: any[] = [
                {
                    centralizedDirectoryPath: '.kody-rules/review',
                    repositoryId: undefined,
                    directoryPath: undefined,
                    ruleType: 'standard' as any,
                    ruleFilePath: '.kody-rules/review/rejected.yml',
                    path: '.kody-rules/review/rejected.yml',
                },
            ];

            const mockRuleContent = {
                title: 'Rejected Rule',
                rule: 'Should stay hidden',
                examples: [],
                inheritance: { inheritable: true, exclude: [], include: [] },
            };

            mockCodeManagementService.getRepositoryTree.mockResolvedValue([]);
            mockCodeManagementService.getDefaultBranch.mockResolvedValue(
                'main',
            );
            mockCodeManagementService.getRepositoryContentFile.mockResolvedValue(
                {
                    data: {
                        content: Buffer.from(
                            yaml.dump(mockRuleContent),
                        ).toString('base64'),
                        encoding: 'base64',
                    },
                },
            );

            mockParametersService.findByKey.mockResolvedValue({
                configValue: {
                    repository: { name: 'central-repo', id: 'central-repo-id' },
                },
            });

            mockIntegrationConfigService.findIntegrationConfigFormatted.mockResolvedValue(
                [],
            );
            mockKodyRulesService.findByOrganizationId.mockResolvedValue({
                rules: [
                    {
                        uuid: 'rejected-rule-uuid',
                        status: 'rejected',
                        centralizedConfig: {
                            path: '.kody-rules/review/rejected.yml',
                            status: 'synced',
                        },
                    },
                ],
            });
            mockCreateOrUpdateKodyRulesUseCase.execute.mockResolvedValue({
                uuid: 'rejected-rule-uuid',
            });

            await service.synchronizeKodyRules({
                organizationAndTeamData,
                ruleFiles,
                actor,
            });

            expect(
                mockCreateOrUpdateKodyRulesUseCase.execute,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    uuid: 'rejected-rule-uuid',
                    status: 'rejected',
                }),
                'org-1',
                expect.any(Object),
                true,
                'team-1',
            );
        });

        it('should update existing active rule when sourcePath matches', async () => {
            const ruleFiles: any[] = [
                {
                    centralizedDirectoryPath: '.kody-rules/review',
                    repositoryId: undefined,
                    directoryPath: undefined,
                    ruleType: 'standard' as any,
                    ruleFilePath: '.kody-rules/review/style.yml',
                    path: '.kody-rules/review/style.yml',
                },
            ];

            const mockRuleContent = {
                title: 'Style Rule',
                rule: 'Prefer const over let',
                examples: [],
                inheritance: { inheritable: true, exclude: [], include: [] },
            };

            mockCodeManagementService.getRepositoryTree.mockResolvedValue([]);
            mockCodeManagementService.getDefaultBranch.mockResolvedValue(
                'main',
            );
            mockCodeManagementService.getRepositoryContentFile.mockResolvedValue(
                {
                    data: {
                        content: Buffer.from(
                            yaml.dump(mockRuleContent),
                        ).toString('base64'),
                        encoding: 'base64',
                    },
                },
            );

            mockParametersService.findByKey.mockResolvedValue({
                configValue: {
                    repository: { name: 'central-repo', id: 'central-repo-id' },
                },
            });

            mockIntegrationConfigService.findIntegrationConfigFormatted.mockResolvedValue(
                [],
            );
            mockKodyRulesService.findByOrganizationId.mockResolvedValue({
                rules: [
                    {
                        uuid: 'active-rule-uuid',
                        status: 'active',
                        centralizedConfig: {
                            path: '.kody-rules/review/style.yml',
                            status: 'synced',
                        },
                    },
                ],
            });
            mockCreateOrUpdateKodyRulesUseCase.execute.mockResolvedValue({
                uuid: 'active-rule-uuid',
            });

            const result = await service.synchronizeKodyRules({
                organizationAndTeamData,
                ruleFiles,
                actor,
            });

            expect(result.success).toBe(true);
            expect(
                mockCreateOrUpdateKodyRulesUseCase.execute,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    uuid: 'active-rule-uuid',
                    centralizedConfig: {
                        path: '.kody-rules/review/style.yml',
                        status: 'synced',
                        sourceRepositoryId: 'central-repo-id',
                    },
                    status: 'active',
                }),
                'org-1',
                expect.any(Object),
                true,
                'team-1',
            );
        });

        it('should resurrect a DELETED rule when the YAML file is present again', async () => {
            // Stale cleanup can soft-delete a rule whose file is only on an
            // open PR. After that PR merges, git is source of truth: the
            // file is on the default branch, so sync must restore ACTIVE
            // instead of preserving DELETED (which hid the rule in the UI).
            const ruleFiles: any[] = [
                {
                    centralizedDirectoryPath: '.kody-rules/review',
                    repositoryId: undefined,
                    directoryPath: undefined,
                    ruleType: 'standard' as any,
                    ruleFilePath: '.kody-rules/review/docs.yml',
                    path: '.kody-rules/review/docs.yml',
                },
            ];

            const mockRuleContent = {
                title: 'Docs must not contradict the change',
                rule: 'Flag contradictions, not missing docs',
                examples: [],
                inheritance: { inheritable: true, exclude: [], include: [] },
            };

            mockCodeManagementService.getRepositoryTree.mockResolvedValue([]);
            mockCodeManagementService.getDefaultBranch.mockResolvedValue(
                'main',
            );
            mockCodeManagementService.getRepositoryContentFile.mockResolvedValue(
                {
                    data: {
                        content: Buffer.from(
                            yaml.dump(mockRuleContent),
                        ).toString('base64'),
                        encoding: 'base64',
                    },
                },
            );

            mockParametersService.findByKey.mockResolvedValue({
                configValue: {
                    repository: { name: 'central-repo', id: 'central-repo-id' },
                },
            });

            mockIntegrationConfigService.findIntegrationConfigFormatted.mockResolvedValue(
                [],
            );
            mockKodyRulesService.findByOrganizationId.mockResolvedValue({
                rules: [
                    {
                        uuid: 'deleted-rule-uuid',
                        status: 'deleted',
                        origin: 'user',
                        centralizedConfig: {
                            path: '.kody-rules/review/docs.yml',
                            status: 'synced',
                        },
                    },
                ],
            });
            mockCreateOrUpdateKodyRulesUseCase.execute.mockResolvedValue({
                uuid: 'deleted-rule-uuid',
            });

            await service.synchronizeKodyRules({
                organizationAndTeamData,
                ruleFiles,
                actor,
            });

            expect(
                mockCreateOrUpdateKodyRulesUseCase.execute,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    uuid: 'deleted-rule-uuid',
                    status: 'active',
                    origin: 'user',
                    centralizedConfig: {
                        path: '.kody-rules/review/docs.yml',
                        status: 'synced',
                        sourceRepositoryId: 'central-repo-id',
                    },
                }),
                'org-1',
                expect.any(Object),
                true,
                'team-1',
            );
        });

        it('should resurrect a DELETED rule as PAUSED when YAML enabled is false', async () => {
            const ruleFiles: any[] = [
                {
                    centralizedDirectoryPath: '.kody-rules/review',
                    repositoryId: undefined,
                    directoryPath: undefined,
                    ruleType: 'standard' as any,
                    ruleFilePath: '.kody-rules/review/paused.yml',
                    path: '.kody-rules/review/paused.yml',
                },
            ];

            const mockRuleContent = {
                title: 'Paused after restore',
                rule: 'Stay paused',
                enabled: false,
                examples: [],
                inheritance: { inheritable: true, exclude: [], include: [] },
            };

            mockCodeManagementService.getRepositoryTree.mockResolvedValue([]);
            mockCodeManagementService.getDefaultBranch.mockResolvedValue(
                'main',
            );
            mockCodeManagementService.getRepositoryContentFile.mockResolvedValue(
                {
                    data: {
                        content: Buffer.from(
                            yaml.dump(mockRuleContent),
                        ).toString('base64'),
                        encoding: 'base64',
                    },
                },
            );

            mockParametersService.findByKey.mockResolvedValue({
                configValue: {
                    repository: { name: 'central-repo', id: 'central-repo-id' },
                },
            });

            mockIntegrationConfigService.findIntegrationConfigFormatted.mockResolvedValue(
                [],
            );
            mockKodyRulesService.findByOrganizationId.mockResolvedValue({
                rules: [
                    {
                        uuid: 'deleted-paused-uuid',
                        status: 'deleted',
                        centralizedConfig: {
                            path: '.kody-rules/review/paused.yml',
                            status: 'synced',
                        },
                    },
                ],
            });
            mockCreateOrUpdateKodyRulesUseCase.execute.mockResolvedValue({
                uuid: 'deleted-paused-uuid',
            });

            await service.synchronizeKodyRules({
                organizationAndTeamData,
                ruleFiles,
                actor,
            });

            expect(
                mockCreateOrUpdateKodyRulesUseCase.execute,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    uuid: 'deleted-paused-uuid',
                    status: 'paused',
                }),
                'org-1',
                expect.any(Object),
                true,
                'team-1',
            );
        });

        it('should handle YAML parsing errors gracefully', async () => {
            const ruleFiles: any[] = [
                {
                    centralizedDirectoryPath: '.kody-rules/memories',
                    ruleFilePath: '.kody-rules/memories/invalid.yml',
                    path: '.kody-rules/memories/invalid.yml',
                    ruleType: 'memory' as any,
                },
            ];

            mockParametersService.findByKey.mockResolvedValue({
                configValue: {
                    repository: { name: 'central-repo', id: 'central-repo-id' },
                },
            });
            mockKodyRulesService.findByOrganizationId.mockResolvedValue({
                rules: [],
            });

            mockCodeManagementService.getRepositoryContentFile.mockResolvedValue(
                {
                    data: {
                        content: Buffer.from('invalid: yaml: content: ['), // Invalid YAML
                        encoding: 'base64',
                    },
                },
            );

            const result = await service.synchronizeKodyRules({
                organizationAndTeamData,
                ruleFiles,
                actor,
            });

            // #1518: a per-file failure must NOT be reported as an overall
            // success — the sync is incomplete and the caller has to know.
            expect(result.success).toBe(false);
            expect(result.message).toContain('incomplete');
            expect(result.failureDetails).toHaveLength(1);
            expect(result.failureDetails![0].file).toBe(
                '.kody-rules/memories/invalid.yml',
            );
        });
    });

    describe('removeStaleKodyRules', () => {
        it('should remove stale centralized rules not present in centralized files', async () => {
            mockKodyRulesService.findByOrganizationId.mockResolvedValue({
                toJson: () => ({
                    rules: [
                        {
                            uuid: 'pending-merge-rule-1',
                            title: 'Pending merge rule',
                            status: 'active',
                            centralizedConfig: {
                                path: '.kody-rules/review/pending.yml',
                                status: 'pending_delete',
                            },
                        },
                    ],
                }),
            });

            mockDeleteRuleInOrganizationByIdKodyRulesUseCase.execute.mockResolvedValue(
                true,
            );

            const result = await service.removeStaleKodyRules({
                organizationAndTeamData,
                actor,
                // Non-empty discovery (a real file list that just doesn't
                // include pending.yml) so the #1518 empty-discovery guard does
                // not trigger — this validates genuine stale removal.
                ruleFiles: [{ path: '.kody-rules/review/other.yml' } as any],
            });

            expect(result.success).toBe(true);
            expect(
                mockDeleteRuleInOrganizationByIdKodyRulesUseCase.execute,
            ).toHaveBeenCalledWith('pending-merge-rule-1', actor);
        });

        it('should NOT delete rules that were never part of the centralized config', async () => {
            // Pending/rejected/manual rules have no centralizedConfig.path —
            // they aren't exported, so the stale-cleanup must leave them alone
            // instead of treating a missing path as "stale".
            mockKodyRulesService.findByOrganizationId.mockResolvedValue({
                toJson: () => ({
                    rules: [
                        { uuid: 'pending-rule', status: 'pending' },
                        { uuid: 'rejected-rule', status: 'rejected' },
                        {
                            uuid: 'manual-rule',
                            status: 'active',
                            centralizedConfig: null,
                        },
                        {
                            uuid: 'synced-rule',
                            status: 'active',
                            centralizedConfig: {
                                path: '.kody-rules/review/kept.yml',
                                status: 'synced',
                            },
                        },
                    ],
                }),
            });

            mockDeleteRuleInOrganizationByIdKodyRulesUseCase.execute.mockResolvedValue(
                true,
            );

            const result = await service.removeStaleKodyRules({
                organizationAndTeamData,
                actor,
                ruleFiles: [{ path: '.kody-rules/review/kept.yml' } as any],
            });

            expect(result.success).toBe(true);
            // The synced rule is still present in the files → not deleted.
            // None of the path-less rules are deleted either.
            expect(
                mockDeleteRuleInOrganizationByIdKodyRulesUseCase.execute,
            ).not.toHaveBeenCalled();
        });

        it('should NOT delete PENDING_ADD rules whose file is only on an open PR', async () => {
            // Sync reads the default branch. A newly created rule is exported
            // to a mutation PR first, so its YAML is not in discovery yet.
            // Treating that as "stale" is what made existing rules vanish
            // from the UI when adding another rule with centralized config.
            mockKodyRulesService.findByOrganizationId.mockResolvedValue({
                toJson: () => ({
                    rules: [
                        {
                            uuid: 'pending-add-rule',
                            title: 'Docs must not contradict the change',
                            status: 'active',
                            centralizedConfig: {
                                path: '.kody-rules/review/docs.yml',
                                status: 'pending_add',
                            },
                        },
                        {
                            uuid: 'synced-rule',
                            title: 'Keep me',
                            status: 'active',
                            centralizedConfig: {
                                path: '.kody-rules/review/kept.yml',
                                status: 'synced',
                            },
                        },
                    ],
                }),
            });

            const result = await service.removeStaleKodyRules({
                organizationAndTeamData,
                actor,
                ruleFiles: [{ path: '.kody-rules/review/kept.yml' } as any],
            });

            expect(result.success).toBe(true);
            expect(
                mockDeleteRuleInOrganizationByIdKodyRulesUseCase.execute,
            ).not.toHaveBeenCalled();
        });

        it('should NOT delete PENDING_EDIT rules whose file is only on an open PR', async () => {
            mockKodyRulesService.findByOrganizationId.mockResolvedValue({
                toJson: () => ({
                    rules: [
                        {
                            uuid: 'pending-edit-rule',
                            title: 'Renamed on the PR',
                            status: 'active',
                            centralizedConfig: {
                                path: '.kody-rules/review/renamed.yml',
                                status: 'pending_edit',
                            },
                        },
                    ],
                }),
            });

            const result = await service.removeStaleKodyRules({
                organizationAndTeamData,
                actor,
                ruleFiles: [{ path: '.kody-rules/review/other.yml' } as any],
            });

            expect(result.success).toBe(true);
            expect(
                mockDeleteRuleInOrganizationByIdKodyRulesUseCase.execute,
            ).not.toHaveBeenCalled();
        });

        it('should still delete a truly removed synced rule while keeping PENDING_ADD', async () => {
            mockKodyRulesService.findByOrganizationId.mockResolvedValue({
                toJson: () => ({
                    rules: [
                        {
                            uuid: 'pending-add-rule',
                            status: 'active',
                            centralizedConfig: {
                                path: '.kody-rules/review/new.yml',
                                status: 'pending_add',
                            },
                        },
                        {
                            uuid: 'removed-synced-rule',
                            status: 'active',
                            centralizedConfig: {
                                path: '.kody-rules/review/gone.yml',
                                status: 'synced',
                            },
                        },
                    ],
                }),
            });

            mockDeleteRuleInOrganizationByIdKodyRulesUseCase.execute.mockResolvedValue(
                true,
            );

            const result = await service.removeStaleKodyRules({
                organizationAndTeamData,
                actor,
                ruleFiles: [{ path: '.kody-rules/review/other.yml' } as any],
            });

            expect(result.success).toBe(true);
            expect(result.removedRuleCount).toBe(1);
            expect(
                mockDeleteRuleInOrganizationByIdKodyRulesUseCase.execute,
            ).toHaveBeenCalledTimes(1);
            expect(
                mockDeleteRuleInOrganizationByIdKodyRulesUseCase.execute,
            ).toHaveBeenCalledWith('removed-synced-rule', actor);
        });

        it('should NOT delete PENDING_ADD when discovery is empty but the tree read is proven', async () => {
            // First production incident: only the new rule existed (pending_add),
            // default-branch discovery found kodus-config.yml and zero rule
            // files, and #1518 treated that as "user deleted the last rule".
            mockKodyRulesService.findByOrganizationId.mockResolvedValue({
                toJson: () => ({
                    rules: [
                        {
                            uuid: 'pending-add-only',
                            title: 'Docs must not contradict the change',
                            status: 'active',
                            centralizedConfig: {
                                path: '.kody-rules/review/docs.yml',
                                status: 'pending_add',
                            },
                        },
                    ],
                }),
            });

            const result = await service.removeStaleKodyRules({
                organizationAndTeamData,
                actor,
                ruleFiles: [],
                configFiles: [{ path: 'kodus-config.yml' } as any],
            });

            expect(result.success).toBe(true);
            expect(result.removedRuleCount).toBe(0);
            expect(
                mockDeleteRuleInOrganizationByIdKodyRulesUseCase.execute,
            ).not.toHaveBeenCalled();
        });
    });
});

/**
 * `synchronizeKodyRules` — what a rejected rule file tells its owner.
 *
 * Production 2026-09-28: one org synced 7 rule files and failed 22, every one
 * reported as "Rule file does not comply with required schema" — no field, no
 * reason. The zod result that knew which field was wrong was discarded, so the
 * owner (and we) could not tell what to change in the YAML.
 */
describe('CentralizedConfigService.synchronizeKodyRules — rejected rule files', () => {
    const organizationAndTeamData = {
        organizationId: 'org-1',
        teamId: 'team-1',
    } as any;
    const actor = {
        organizationId: 'org-1',
        source: 'sync' as const,
        userEmail: 'sync@kodus.io',
        userId: 'u-1',
    };

    function makeService(ruleContent: Record<string, unknown>) {
        const createOrUpdateKodyRulesUseCase = { execute: jest.fn() };
        const service = new CentralizedConfigService(
            {
                findByKey: jest.fn(),
                findActiveByKeyInOrganization: jest.fn().mockResolvedValue([]),
            } as any, // parametersService
            {
                findIntegrationConfigFormatted: jest.fn().mockResolvedValue([]),
            } as any,
            { connectionServerKey: jest.fn() } as any, // codeManagementService
            { execute: jest.fn() } as any, // updateOrCreateCodeReviewParameterUseCase
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any, // codeBaseConfigService
            createOrUpdateKodyRulesUseCase as any,
            {} as any,
            { findByOrganizationId: jest.fn().mockResolvedValue(null) } as any,
            { lastDetectionFailed: jest.fn().mockResolvedValue(false) } as any,
        );
        jest.spyOn(service, 'getCentralizedConfigRepository').mockResolvedValue(
            { id: 'repo-central', name: 'central' } as any,
        );
        jest.spyOn(service, 'fetchKodyRuleFile').mockResolvedValue(
            ruleContent as any,
        );
        return { service, createOrUpdateKodyRulesUseCase };
    }

    const ruleFile = {
        ruleFilePath: 'app-baseline/.kody-rules/review/add-tests.yml',
        repositoryId: 'repo-1',
    } as any;

    it('names the offending field when a rule fails the schema', async () => {
        const { service, createOrUpdateKodyRulesUseCase } = makeService({
            title: 'Add tests',
            rule: 'Every defensive branch needs a test',
            severity: 'urgent', // not one of low | medium | high | critical
        });

        const result = await service.synchronizeKodyRules({
            organizationAndTeamData,
            ruleFiles: [ruleFile],
            actor,
        });

        expect(createOrUpdateKodyRulesUseCase.execute).not.toHaveBeenCalled();
        expect(result.failureDetails).toHaveLength(1);
        expect(result.failureDetails![0].file).toBe(ruleFile.ruleFilePath);
        expect(result.failureDetails![0].error).toContain('severity');
    });

    it('names every offending field, nested ones by their full path', async () => {
        const { service } = makeService({
            title: 'Add tests',
            rule: 'Every defensive branch needs a test',
            severity: 'urgent',
            inheritance: { inheritable: 'yes', include: [], exclude: [] },
        });

        const result = await service.synchronizeKodyRules({
            organizationAndTeamData,
            ruleFiles: [ruleFile],
            actor,
        });

        const error = result.failureDetails![0].error;
        expect(error).toContain('inheritance.inheritable: ');
        expect(error).toContain('severity: ');
        expect(error).toContain('; ');
    });

    it.each(['Low', 'Medium', 'High', 'CRITICAL'])(
        'syncs a rule whose severity is written %s',
        async (severity) => {
            const { service, createOrUpdateKodyRulesUseCase } = makeService({
                title: 'Add tests',
                rule: 'Every defensive branch needs a test',
                severity,
            });

            const result = await service.synchronizeKodyRules({
                organizationAndTeamData,
                ruleFiles: [ruleFile],
                actor,
            });

            expect(result.failureDetails).toBeUndefined();
            expect(
                createOrUpdateKodyRulesUseCase.execute,
            ).toHaveBeenCalledTimes(1);
            expect(
                createOrUpdateKodyRulesUseCase.execute.mock.calls[0][0]
                    .severity,
            ).toBe(severity.toLowerCase());
        },
    );

    it('defaults a rule without severity to medium', async () => {
        const { service, createOrUpdateKodyRulesUseCase } = makeService({
            title: 'Add tests',
            rule: 'Every defensive branch needs a test',
        });

        const result = await service.synchronizeKodyRules({
            organizationAndTeamData,
            ruleFiles: [ruleFile],
            actor,
        });

        expect(result.failureDetails).toBeUndefined();
        expect(
            createOrUpdateKodyRulesUseCase.execute.mock.calls[0][0].severity,
        ).toBe('medium');
    });

    it('still syncs a rule that passes the schema', async () => {
        const { service, createOrUpdateKodyRulesUseCase } = makeService({
            title: 'Add tests',
            rule: 'Every defensive branch needs a test',
            severity: 'high',
        });

        const result = await service.synchronizeKodyRules({
            organizationAndTeamData,
            ruleFiles: [ruleFile],
            actor,
        });

        expect(createOrUpdateKodyRulesUseCase.execute).toHaveBeenCalledTimes(1);
        expect(result.failureDetails).toBeUndefined();
    });
});
