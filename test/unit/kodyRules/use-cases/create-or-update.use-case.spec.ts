import { NotFoundException } from '@nestjs/common';
import { REQUEST } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';

import { ContextReferenceDetectionService } from '@libs/ai-engine/infrastructure/adapters/services/context/context-reference-detection.service';
import {
    CONTEXT_RESOLUTION_SERVICE_TOKEN,
    IContextResolutionService,
} from '@libs/core/context-resolution/domain/contracts/context-resolution.service.contract';
import {
    CentralizedConfigPrService,
    CentralizedPrMetadata,
} from '@libs/centralized-config/infrastructure/adapters/services/centralized-config-pr.service';
import { PermissionValidationService } from '@libs/ee/shared/services/permissionValidation.service';
import { KODY_RULE_DETECTOR_COMPILER_TOKEN } from '@libs/kodyRules/domain/contracts/kody-rule-detector-compiler.contract';
import { CreateOrUpdateKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/create-or-update.use-case';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';
import {
    IKodyRulesService,
    KODY_RULES_SERVICE_TOKEN,
} from '@libs/kodyRules/domain/contracts/kodyRules.service.contract';
import {
    KodyRuleCentralizedStatus,
    KodyRulesOrigin,
    KodyRulesScope,
    KodyRulesStatus,
    KodyRulesType,
} from '@libs/kodyRules/domain/interfaces/kodyRules.interface';
import { TelemetryService } from '@libs/telemetry/application/services/telemetry.service';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
    }),
}));

describe('CreateOrUpdateKodyRulesUseCase (centralized pending states)', () => {
    let useCase: CreateOrUpdateKodyRulesUseCase;
    let kodyRulesServiceMock: jest.Mocked<IKodyRulesService>;
    let centralizedConfigPrServiceMock: {
        createMutationPullRequestIfEnabled: jest.Mock;
        getCentralizedRepositoryIfEnabled: jest.Mock;
        scopeToRepositoryConnection: jest.Mock;
        resolveRepositoryFolderName: jest.Mock;
        resolveDirectoryGroupFolderName: jest.Mock;
        buildCentralizedPath: jest.Mock;
        sanitizeFileName: jest.Mock;
        buildRuleFileName: jest.Mock;
    };

    beforeEach(async () => {
        kodyRulesServiceMock = {
            createOrUpdate: jest.fn(),
            findById: jest.fn(),
            updateRuleReferences: jest.fn(),
        } as unknown as jest.Mocked<IKodyRulesService>;

        centralizedConfigPrServiceMock = {
            createMutationPullRequestIfEnabled: jest.fn(),
            getCentralizedRepositoryIfEnabled: jest.fn(),
            scopeToRepositoryConnection: jest.fn(
                async (organizationAndTeamData) => organizationAndTeamData,
            ),
            resolveRepositoryFolderName: jest.fn(),
            resolveDirectoryGroupFolderName: jest.fn().mockResolvedValue(null),
            buildCentralizedPath: jest.fn(),
            sanitizeFileName: jest.fn(),
            buildRuleFileName: jest.fn(
                (title?: string, uuid?: string) =>
                    `${centralizedConfigPrServiceMock.sanitizeFileName(
                        title,
                        'rule',
                    )}${uuid ? `-${String(uuid).slice(0, 8)}` : ''}.yml`,
            ),
        };

        centralizedConfigPrServiceMock.getCentralizedRepositoryIfEnabled.mockResolvedValue(
            null,
        );

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                {
                    provide: TelemetryService,
                    useValue: {
                        kodyRuleChanged: jest.fn(),
                        kodyRulesImported: jest.fn(),
                    },
                },
                CreateOrUpdateKodyRulesUseCase,
                {
                    provide: KODY_RULES_SERVICE_TOKEN,
                    useValue: kodyRulesServiceMock,
                },
                {
                    provide: CONTEXT_RESOLUTION_SERVICE_TOKEN,
                    useValue: {
                        getTeamIdByOrganizationAndRepository: jest.fn(),
                        getRepositoryNameByOrganizationAndRepository: jest.fn(),
                    } as Partial<IContextResolutionService>,
                },
                {
                    provide: AuthorizationService,
                    useValue: {
                        ensure: jest.fn().mockResolvedValue(undefined),
                    },
                },
                {
                    provide: ContextReferenceDetectionService,
                    useValue: {
                        detectAndSaveReferences: jest.fn(),
                    },
                },
                {
                    provide: CentralizedConfigPrService,
                    useValue: centralizedConfigPrServiceMock,
                },
                {
                    provide: PermissionValidationService,
                    useValue: {
                        getBYOKConfig: jest.fn().mockResolvedValue(null),
                        resolveTaskSlot: jest.fn().mockResolvedValue(null),
                        getSubscriptionStatus: jest
                            .fn()
                            .mockResolvedValue(undefined),
                    },
                },
                {
                    provide: KODY_RULE_DETECTOR_COMPILER_TOKEN,
                    useValue: {
                        compileAndSave: jest.fn().mockResolvedValue(undefined),
                    },
                },
                {
                    provide: REQUEST,
                    useValue: {
                        user: {
                            organization: { uuid: 'org-1' },
                            team: { uuid: 'team-1' },
                            uuid: 'user-1',
                            email: 'dev@kodus.io',
                        },
                    },
                },
            ],
        }).compile();

        useCase = module.get(CreateOrUpdateKodyRulesUseCase);
    });

    it('rejects a foreign rule before creating a centralized PR', async () => {
        kodyRulesServiceMock.findById.mockImplementation(
            async (...args: unknown[]) =>
                args[1] === 'org-1'
                    ? null
                    : ({
                          uuid: 'foreign-rule',
                          title: 'Private rule',
                          rule: 'Private content',
                          repositoryId: 'foreign-repo',
                          type: KodyRulesType.STANDARD,
                          examples: [
                              {
                                  snippet: 'private source code',
                                  isCorrect: true,
                              },
                          ],
                      } as any),
        );
        centralizedConfigPrServiceMock.createMutationPullRequestIfEnabled.mockResolvedValue(
            { mode: 'centralized-pr' },
        );

        await expect(
            useCase.execute(
                {
                    uuid: 'foreign-rule',
                    title: 'Requested title',
                    rule: 'Requested text',
                    repositoryId: 'repo-1',
                    type: KodyRulesType.STANDARD,
                } as any,
                'org-1',
                undefined,
                false,
                'team-1',
                {
                    uuid: 'owner-1',
                    email: 'owner@example.com',
                    organization: { uuid: 'org-1' },
                } as any,
            ),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(
            centralizedConfigPrServiceMock.createMutationPullRequestIfEnabled,
        ).not.toHaveBeenCalled();
        expect(kodyRulesServiceMock.createOrUpdate).not.toHaveBeenCalled();
    });

    // The repository drops undefined fields from its $set, so only an explicit
    // null clears the pointer of a rule that references nothing — else the
    // review keeps loading an empty revision for it.
    it('clears the context reference pointer with null when detection returns no id', async () => {
        const detection = (useCase as any).contextReferenceDetectionService;
        detection.detectAndSaveReferences.mockResolvedValue(undefined);

        await (useCase as any).detectAndSaveReferencesAsync(
            'rule-1',
            'Every defensive branch needs a test',
            'repo-1',
            { organizationId: 'org-1', teamId: 'team-1' },
        );

        expect(kodyRulesServiceMock.updateRuleReferences).toHaveBeenCalledWith(
            'org-1',
            'rule-1',
            { contextReferenceId: null },
        );
    });

    it('detects references on the ruleGeneration task, not codeReview', async () => {
        const detection = (useCase as any).contextReferenceDetectionService;
        detection.detectAndSaveReferences.mockResolvedValue(undefined);
        const permission = (useCase as any).permissionValidationService;

        await (useCase as any).detectAndSaveReferencesAsync(
            'rule-1',
            'Follow the conventions in docs/style.md',
            'repo-1',
            { organizationId: 'org-1', teamId: 'team-1' },
        );

        expect(permission.resolveTaskSlot).toHaveBeenCalledWith(
            expect.anything(),
            'ruleGeneration',
        );
        expect(permission.resolveTaskSlot).not.toHaveBeenCalledWith(
            expect.anything(),
            'codeReview',
        );
    });

    it('persists the context reference id when detection returns one', async () => {
        const detection = (useCase as any).contextReferenceDetectionService;
        detection.detectAndSaveReferences.mockResolvedValue('revision-9');

        await (useCase as any).detectAndSaveReferencesAsync(
            'rule-1',
            'Follow the conventions in docs/style.md',
            'repo-1',
            { organizationId: 'org-1', teamId: 'team-1' },
        );

        expect(kodyRulesServiceMock.updateRuleReferences).toHaveBeenCalledWith(
            'org-1',
            'rule-1',
            { contextReferenceId: 'revision-9' },
        );
    });

    it('persists create flow as pending_add when centralized PR mode is active', async () => {
        centralizedConfigPrServiceMock.createMutationPullRequestIfEnabled.mockResolvedValue(
            {
                mode: 'centralized-pr',
                prUrl: 'https://example.com/pr/10',
            } as CentralizedPrMetadata,
        );
        centralizedConfigPrServiceMock.resolveRepositoryFolderName.mockResolvedValue(
            'repo-one',
        );
        centralizedConfigPrServiceMock.sanitizeFileName.mockReturnValue(
            'avoid-debug',
        );
        centralizedConfigPrServiceMock.buildCentralizedPath.mockImplementation(
            ({ repositoryFolder, relativePath }) =>
                `${repositoryFolder}/${relativePath}`,
        );

        kodyRulesServiceMock.findById.mockResolvedValue(null);
        const result = await useCase.execute(
            {
                type: KodyRulesType.STANDARD,
                title: 'Avoid debug logs',
                rule: 'Do not commit debug logs',
                severity: 'medium' as any,
                scope: KodyRulesScope.FILE,
                path: '**/*',
                origin: KodyRulesOrigin.MANUAL,
                repositoryId: 'repo-1',
                examples: [],
            },
            'org-1',
        );

        expect(result).toEqual(
            expect.objectContaining({ mode: 'centralized-pr' }),
        );
        expect(kodyRulesServiceMock.createOrUpdate).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                title: 'Avoid debug logs',
                repositoryId: 'repo-1',
                status: KodyRulesStatus.ACTIVE,
                centralizedConfig: {
                    path: 'repo-one/.kody-rules/review/avoid-debug.yml',
                    status: KodyRuleCentralizedStatus.PENDING_ADD,
                },
            }),
            expect.anything(),
        );
    });

    it('keeps existing centralized source path when updating a centralized-pending rule', async () => {
        centralizedConfigPrServiceMock.createMutationPullRequestIfEnabled.mockResolvedValue(
            {
                mode: 'centralized-pr',
                prUrl: 'https://example.com/pr/10',
            } as CentralizedPrMetadata,
        );
        centralizedConfigPrServiceMock.resolveRepositoryFolderName.mockResolvedValue(
            'repo-one',
        );

        kodyRulesServiceMock.findById.mockResolvedValue({
            uuid: 'rule-1',
            type: KodyRulesType.STANDARD,
            title: 'Avoid debug logs',
            rule: 'Do not commit debug logs',
            severity: 'medium',
            scope: KodyRulesScope.FILE,
            path: '**/*',
            origin: KodyRulesOrigin.MANUAL,
            repositoryId: 'repo-1',
            status: KodyRulesStatus.ACTIVE,
            centralizedConfig: {
                path: 'repo-one/.kody-rules/review/existing.yml',
                status: KodyRuleCentralizedStatus.PENDING_EDIT,
            },
        } as any);
        kodyRulesServiceMock.createOrUpdate.mockResolvedValue({
            uuid: 'rule-1',
        } as any);

        await useCase.execute(
            {
                uuid: 'rule-1',
                type: KodyRulesType.STANDARD,
                title: 'Avoid debug logs v2',
                rule: 'Do not commit verbose debug logs',
                severity: 'medium' as any,
                scope: KodyRulesScope.FILE,
                path: '**/*',
                origin: KodyRulesOrigin.MANUAL,
                repositoryId: 'repo-1',
                examples: [],
            },
            'org-1',
        );

        expect(kodyRulesServiceMock.createOrUpdate).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                uuid: 'rule-1',
                status: KodyRulesStatus.ACTIVE,
                centralizedConfig: {
                    path: 'repo-one/.kody-rules/review/existing.yml',
                    status: KodyRuleCentralizedStatus.PENDING_EDIT,
                },
            }),
            expect.anything(),
        );
    });

    it('uses explicit teamId for global rule centralized mutation and writes pending_add snapshot', async () => {
        centralizedConfigPrServiceMock.createMutationPullRequestIfEnabled.mockResolvedValue(
            {
                mode: 'centralized-pr',
                prUrl: 'https://example.com/pr/11',
            } as CentralizedPrMetadata,
        );
        centralizedConfigPrServiceMock.resolveRepositoryFolderName.mockResolvedValue(
            'global',
        );
        centralizedConfigPrServiceMock.sanitizeFileName.mockReturnValue(
            'no-hardcoded-secrets',
        );
        centralizedConfigPrServiceMock.buildCentralizedPath.mockImplementation(
            ({ repositoryFolder, relativePath }) =>
                `${repositoryFolder}/${relativePath}`,
        );

        (useCase as any).request = {
            user: {
                organization: { uuid: 'org-1' },
                uuid: 'user-1',
                email: 'dev@kodus.io',
            },
        };

        kodyRulesServiceMock.findById.mockResolvedValue(null);

        await useCase.execute(
            {
                type: KodyRulesType.STANDARD,
                title: 'No hardcoded secrets',
                rule: 'Avoid hardcoded credentials in source code',
                severity: 'high' as any,
                scope: KodyRulesScope.FILE,
                path: '**/*',
                origin: KodyRulesOrigin.MANUAL,
                repositoryId: 'global',
                examples: [],
            },
            'org-1',
            undefined,
            undefined,
            'team-explicit',
        );

        expect(
            centralizedConfigPrServiceMock.createMutationPullRequestIfEnabled,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-explicit',
                },
                repositoryId: 'global',
            }),
        );

        expect(kodyRulesServiceMock.createOrUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
                organizationId: 'org-1',
                teamId: 'team-explicit',
            }),
            expect.objectContaining({
                repositoryId: 'global',
                status: KodyRulesStatus.ACTIVE,
                centralizedConfig: {
                    path: 'global/.kody-rules/review/no-hardcoded-secrets.yml',
                    status: KodyRuleCentralizedStatus.PENDING_ADD,
                },
            }),
            expect.anything(),
        );
    });

    it('updates existing file path when legacy rule has no centralizedConfig path', async () => {
        centralizedConfigPrServiceMock.createMutationPullRequestIfEnabled.mockResolvedValue(
            {
                mode: 'centralized-pr',
                prUrl: 'https://example.com/pr/12',
            } as CentralizedPrMetadata,
        );
        centralizedConfigPrServiceMock.resolveRepositoryFolderName.mockResolvedValue(
            'repo-one',
        );
        centralizedConfigPrServiceMock.sanitizeFileName
            .mockReturnValueOnce('legacy-title')
            .mockReturnValueOnce('legacy-title');
        centralizedConfigPrServiceMock.buildCentralizedPath.mockImplementation(
            ({ repositoryFolder, relativePath }) =>
                `${repositoryFolder}/${relativePath}`,
        );

        kodyRulesServiceMock.findById.mockResolvedValue({
            uuid: 'rule-legacy-1',
            type: KodyRulesType.STANDARD,
            title: 'Legacy Title',
            rule: 'Original rule content',
            severity: 'medium',
            scope: KodyRulesScope.FILE,
            path: '**/*',
            origin: KodyRulesOrigin.MANUAL,
            repositoryId: 'repo-1',
            status: KodyRulesStatus.ACTIVE,
            centralizedConfig: undefined,
        } as any);
        kodyRulesServiceMock.createOrUpdate.mockResolvedValue({
            uuid: 'rule-legacy-1',
        } as any);

        await useCase.execute(
            {
                uuid: 'rule-legacy-1',
                type: KodyRulesType.STANDARD,
                title: 'New Title',
                rule: 'Updated rule content',
                severity: 'medium' as any,
                scope: KodyRulesScope.FILE,
                path: '**/*',
                origin: KodyRulesOrigin.MANUAL,
                repositoryId: 'repo-1',
                examples: [],
            },
            'org-1',
        );

        expect(
            centralizedConfigPrServiceMock.createMutationPullRequestIfEnabled,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                repositoryId: 'repo-1',
                files: expect.any(Function),
            }),
        );

        expect(kodyRulesServiceMock.createOrUpdate).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                uuid: 'rule-legacy-1',
                status: KodyRulesStatus.ACTIVE,
                centralizedConfig: {
                    path: 'repo-one/.kody-rules/review/legacy-title-rule-leg.yml',
                    status: KodyRuleCentralizedStatus.PENDING_EDIT,
                },
            }),
            expect.anything(),
        );
    });

    it('bypasses centralized PR routing for internal sync actor', async () => {
        kodyRulesServiceMock.createOrUpdate.mockResolvedValue({
            uuid: 'synced-rule-1',
        } as any);

        const result = await useCase.execute(
            {
                type: KodyRulesType.STANDARD,
                title: 'Synced from centralized',
                rule: 'Always prefer safe defaults',
                severity: 'medium' as any,
                scope: KodyRulesScope.FILE,
                path: '**/*',
                origin: KodyRulesOrigin.MANUAL,
                repositoryId: 'repo-1',
                examples: [],
            },
            'org-1',
            {
                userId: 'kody',
                userEmail: 'kody@kodus.io',
            },
            true,
        );

        expect(
            centralizedConfigPrServiceMock.createMutationPullRequestIfEnabled,
        ).not.toHaveBeenCalled();
        expect(kodyRulesServiceMock.createOrUpdate).toHaveBeenCalled();
        expect(result).toEqual(
            expect.objectContaining({ uuid: 'synced-rule-1' }),
        );
    });

    it('throws and avoids direct DB write when centralized is enabled but PR routing returns direct', async () => {
        centralizedConfigPrServiceMock.createMutationPullRequestIfEnabled.mockResolvedValue(
            {
                mode: 'direct',
            },
        );
        centralizedConfigPrServiceMock.getCentralizedRepositoryIfEnabled.mockResolvedValue(
            {
                id: 'central-repo-id',
                name: 'central-repo',
            },
        );

        kodyRulesServiceMock.findById.mockResolvedValue(null);

        await expect(
            useCase.execute(
                {
                    type: KodyRulesType.STANDARD,
                    title: 'Avoid debug logs',
                    rule: 'Do not commit debug logs',
                    severity: 'medium' as any,
                    scope: KodyRulesScope.FILE,
                    path: '**/*',
                    origin: KodyRulesOrigin.MANUAL,
                    repositoryId: 'repo-1',
                    examples: [],
                },
                'org-1',
            ),
        ).rejects.toThrow(
            'Centralized config is enabled, but rule mutation was not routed through centralized PR flow',
        );

        expect(kodyRulesServiceMock.createOrUpdate).not.toHaveBeenCalled();
    });

    it('does NOT route a PENDING rule through centralized config — persists directly, no throw', async () => {
        // Centralized config is the source of truth for approved rules only.
        // A rule awaiting approval (e.g. a gated IDE-synced rule) must be
        // written to the DB as pending, not exported to the rolling PR.
        centralizedConfigPrServiceMock.getCentralizedRepositoryIfEnabled.mockResolvedValue(
            { id: 'central-repo-id', name: 'central-repo' },
        );
        kodyRulesServiceMock.findById.mockResolvedValue(null);
        kodyRulesServiceMock.createOrUpdate.mockResolvedValue({
            uuid: 'pending-rule-1',
        } as any);

        const result = await useCase.execute(
            {
                type: KodyRulesType.STANDARD,
                title: 'Auto-synced rule',
                rule: 'From a repo file',
                severity: 'medium' as any,
                scope: KodyRulesScope.FILE,
                path: '**/*',
                origin: KodyRulesOrigin.REPO_FILE_SYNC,
                repositoryId: 'repo-1',
                examples: [],
                status: KodyRulesStatus.PENDING,
            },
            'org-1',
        );

        expect(
            centralizedConfigPrServiceMock.createMutationPullRequestIfEnabled,
        ).not.toHaveBeenCalled();
        expect(kodyRulesServiceMock.createOrUpdate).toHaveBeenCalled();
        expect(result).toEqual(
            expect.objectContaining({ uuid: 'pending-rule-1' }),
        );
    });

    describe('a workspace with several Git connections', () => {
        // Connection A has a centralized config; connection B has none.
        beforeEach(() => {
            centralizedConfigPrServiceMock.scopeToRepositoryConnection.mockImplementation(
                async (organizationAndTeamData, repositoryId, ruleSource) => {
                    if (ruleSource?.sourceConnectionId) {
                        return {
                            ...organizationAndTeamData,
                            integrationId: ruleSource.sourceConnectionId,
                        };
                    }
                    return repositoryId === 'repo-b'
                        ? {
                              ...organizationAndTeamData,
                              integrationId: 'conn-b',
                          }
                        : organizationAndTeamData;
                },
            );
            centralizedConfigPrServiceMock.getCentralizedRepositoryIfEnabled.mockImplementation(
                async (organizationAndTeamData) =>
                    organizationAndTeamData.integrationId === 'conn-b'
                        ? null
                        : { id: 'central-repo-id', name: 'central-repo' },
            );
            centralizedConfigPrServiceMock.createMutationPullRequestIfEnabled.mockResolvedValue(
                { mode: 'direct' },
            );
        });

        it("saves a rule of a repository whose connection has no centralized config, while another connection's has one", async () => {
            kodyRulesServiceMock.findById.mockResolvedValue(null);
            kodyRulesServiceMock.createOrUpdate.mockResolvedValue({
                uuid: 'rule-b',
            } as any);

            const result = await useCase.execute(
                {
                    type: KodyRulesType.STANDARD,
                    title: 'Avoid debug logs',
                    rule: 'Do not commit debug logs',
                    severity: 'medium' as any,
                    scope: KodyRulesScope.FILE,
                    path: '**/*',
                    origin: KodyRulesOrigin.MANUAL,
                    repositoryId: 'repo-b',
                    examples: [],
                },
                'org-1',
                undefined,
                false,
                'team-1',
            );

            expect(kodyRulesServiceMock.createOrUpdate).toHaveBeenCalledTimes(
                1,
            );
            expect(
                kodyRulesServiceMock.createOrUpdate.mock.calls[0][1],
            ).toMatchObject({
                repositoryId: 'repo-b',
                rule: 'Do not commit debug logs',
            });
            expect(result).toEqual(expect.objectContaining({ uuid: 'rule-b' }));
        });

        it("saves a global rule that connection B's own config synced once that config is off", async () => {
            const synced = {
                uuid: 'rule-g',
                type: KodyRulesType.STANDARD,
                title: 'Global of B',
                rule: 'Rule text',
                severity: 'medium',
                scope: KodyRulesScope.FILE,
                path: '**/*',
                origin: KodyRulesOrigin.MANUAL,
                repositoryId: 'global',
                status: KodyRulesStatus.ACTIVE,
                centralizedConfig: {
                    path: '.kody-rules/review/global-of-b.yml',
                    status: KodyRuleCentralizedStatus.SYNCED,
                    sourceRepositoryId: 'cfg-b',
                    sourceConnectionId: 'conn-b',
                    connectionScoped: true,
                },
            };
            kodyRulesServiceMock.findById.mockResolvedValue(synced as any);
            kodyRulesServiceMock.createOrUpdate.mockResolvedValue({
                uuid: 'rule-g',
            } as any);

            await useCase.execute(
                { ...synced, rule: 'Edited text', examples: [] } as any,
                'org-1',
                undefined,
                false,
                'team-1',
            );

            expect(kodyRulesServiceMock.createOrUpdate).toHaveBeenCalledTimes(
                1,
            );
            expect(
                kodyRulesServiceMock.createOrUpdate.mock.calls[0][1],
            ).toMatchObject({
                uuid: 'rule-g',
                repositoryId: 'global',
                rule: 'Edited text',
            });
        });

        it('still refuses a direct write on a repository whose connection has a centralized config', async () => {
            kodyRulesServiceMock.findById.mockResolvedValue(null);

            await expect(
                useCase.execute(
                    {
                        type: KodyRulesType.STANDARD,
                        title: 'Avoid debug logs',
                        rule: 'Do not commit debug logs',
                        severity: 'medium' as any,
                        scope: KodyRulesScope.FILE,
                        path: '**/*',
                        origin: KodyRulesOrigin.MANUAL,
                        repositoryId: 'repo-a',
                        examples: [],
                    },
                    'org-1',
                    undefined,
                    false,
                    'team-1',
                ),
            ).rejects.toThrow(
                'Centralized config is enabled, but rule mutation was not routed through centralized PR flow',
            );
            expect(kodyRulesServiceMock.createOrUpdate).not.toHaveBeenCalled();
        });
    });
});
