import { Test, TestingModule } from '@nestjs/testing';

import { CentralizedConfigPrService } from '@libs/centralized-config/infrastructure/adapters/services/centralized-config-pr.service';
import { KodyRuleSeverity } from '@libs/ee/kodyRules/dtos/create-kody-rule.dto';
import { CreateOrUpdateKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/create-or-update.use-case';
import { DeleteRuleInOrganizationByIdKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/delete-rule-in-organization-by-id.use-case';
import {
    IKodyRulesService,
    KODY_RULES_SERVICE_TOKEN,
} from '@libs/kodyRules/domain/contracts/kodyRules.service.contract';
import {
    IKodyRule,
    KodyRulesScope,
    KodyRulesStatus,
} from '@libs/kodyRules/domain/interfaces/kodyRules.interface';

import { z } from 'zod';

import { toMcpAuthInfo } from '../auth/mcp-principal';
import {
    CONVERSATION_SOURCE_META_KEY,
    McpToolDefinition,
} from '../types/mcp-tool.interface';
import { KodyRulesTools } from './kodyRules.tools';

// A tool may declare its output as a zod object or as a raw shape.
const outputSchemaOf = (definition: McpToolDefinition) =>
    definition.outputSchema instanceof z.ZodObject
        ? definition.outputSchema
        : z.object(definition.outputSchema);

describe('KodyRulesTools.createKodyRule', () => {
    const baseUrl = 'https://app.kodus.io';
    let tools: KodyRulesTools;
    let mockKodyRulesService: jest.Mocked<IKodyRulesService>;
    let mockCentralizedConfigPrService: jest.Mocked<CentralizedConfigPrService>;
    let mockDeleteRuleUseCase: jest.Mocked<DeleteRuleInOrganizationByIdKodyRulesUseCase>;
    let previousBaseUrl: string | undefined;

    beforeEach(async () => {
        previousBaseUrl = process.env.API_USER_INVITE_BASE_URL;
        process.env.API_USER_INVITE_BASE_URL = baseUrl;

        mockKodyRulesService = {
            createOrUpdate: jest.fn(),
        } as unknown as jest.Mocked<IKodyRulesService>;

        mockCentralizedConfigPrService = {
            createMutationPullRequestIfEnabled: jest
                .fn()
                .mockResolvedValue({ mode: 'direct' }),
            resolveDirectoryGroupFolderName: jest.fn().mockResolvedValue(null),
        } as unknown as jest.Mocked<CentralizedConfigPrService>;

        mockDeleteRuleUseCase =
            {} as unknown as jest.Mocked<DeleteRuleInOrganizationByIdKodyRulesUseCase>;

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                KodyRulesTools,
                {
                    provide: CreateOrUpdateKodyRulesUseCase,
                    useValue: { scheduleDetectorCompile: jest.fn() },
                },
                {
                    provide: KODY_RULES_SERVICE_TOKEN,
                    useValue: mockKodyRulesService,
                },
                {
                    provide: CentralizedConfigPrService,
                    useValue: mockCentralizedConfigPrService,
                },
                {
                    provide: DeleteRuleInOrganizationByIdKodyRulesUseCase,
                    useValue: mockDeleteRuleUseCase,
                },
            ],
        }).compile();

        tools = module.get<KodyRulesTools>(KodyRulesTools);
    });

    afterEach(() => {
        process.env.API_USER_INVITE_BASE_URL = previousBaseUrl;
    });

    const runCreate = (overrides?: { repositoryId?: string }) =>
        tools.createKodyRule().execute(
            {
                organizationId: 'org-1',
                kodyRule: {
                    title: 'Avoid console.log',
                    rule: 'Do not commit console.log statements',
                    severity: KodyRuleSeverity.MEDIUM,
                    scope: KodyRulesScope.PULL_REQUEST,
                    repositoryId: overrides?.repositoryId,
                    teamId: 'team-1',
                },
            } as any,
            undefined,
        );

    it('returns a link to the pending standard-rules list when the rule is PENDING', async () => {
        mockKodyRulesService.createOrUpdate.mockResolvedValue({
            uuid: 'rule-123',
            title: 'Avoid console.log',
            rule: 'Do not commit console.log statements',
            status: KodyRulesStatus.PENDING,
            repositoryId: 'repo-1',
        } as any);

        const result = await runCreate({ repositoryId: 'repo-1' });

        const structured = (result as any).structuredContent;
        expect(structured.success).toBe(true);
        expect(structured.data).toEqual(
            expect.objectContaining({
                uuid: 'rule-123',
                status: KodyRulesStatus.PENDING,
            }),
        );
        expect(structured.link).toBe(
            'https://app.kodus.io/settings/code-review/repo-1/kody-rules?tab=review-rules',
        );
        expect(structured.message).toMatch(/awaiting approval/i);
    });

    it('uses the global scope when no repositoryId is provided', async () => {
        mockKodyRulesService.createOrUpdate.mockResolvedValue({
            uuid: 'rule-456',
            title: 'Avoid console.log',
            rule: 'Do not commit console.log statements',
            status: KodyRulesStatus.PENDING,
            repositoryId: 'global',
        } as any);

        const result = await runCreate();
        const structured = (result as any).structuredContent;

        expect(structured.link).toBe(
            'https://app.kodus.io/settings/code-review/global/kody-rules?tab=review-rules',
        );
    });

    it('returns the edit URL when the rule lands as ACTIVE (no approval needed)', async () => {
        mockKodyRulesService.createOrUpdate.mockResolvedValue({
            uuid: 'rule-789',
            title: 'Avoid console.log',
            rule: 'Do not commit console.log statements',
            status: KodyRulesStatus.ACTIVE,
            repositoryId: 'repo-1',
        } as any);

        const result = await runCreate({ repositoryId: 'repo-1' });
        const structured = (result as any).structuredContent;

        expect(structured.link).toBe(
            'https://app.kodus.io/settings/code-review/repo-1/kody-rules/rule-789?tab=review-rules&teamId=team-1',
        );
        expect(structured.message).not.toMatch(/awaiting/i);
    });

    it('returns the PR URL as both prUrl and link in centralized-PR mode', async () => {
        mockCentralizedConfigPrService.createMutationPullRequestIfEnabled.mockResolvedValueOnce(
            {
                mode: 'centralized-pr',
                prUrl: 'https://github.com/org/repo/pull/42',
                message: 'Centralized config is enabled.',
            } as any,
        );

        const result = await runCreate({ repositoryId: 'repo-1' });
        const structured = (result as any).structuredContent;

        expect(structured.prUrl).toBe('https://github.com/org/repo/pull/42');
        expect(structured.link).toBe('https://github.com/org/repo/pull/42');
        expect(mockKodyRulesService.createOrUpdate).not.toHaveBeenCalled();
    });
});

describe('KodyRulesTools.updateKodyRule', () => {
    const baseUrl = 'https://app.kodus.io';
    const scheduleDetectorCompile = jest.fn();
    let tools: KodyRulesTools;
    let mockKodyRulesService: jest.Mocked<IKodyRulesService>;
    let mockCentralizedConfigPrService: jest.Mocked<CentralizedConfigPrService>;
    let mockDeleteRuleUseCase: jest.Mocked<DeleteRuleInOrganizationByIdKodyRulesUseCase>;
    let previousBaseUrl: string | undefined;

    beforeEach(async () => {
        scheduleDetectorCompile.mockClear();
        previousBaseUrl = process.env.API_USER_INVITE_BASE_URL;
        process.env.API_USER_INVITE_BASE_URL = baseUrl;

        mockKodyRulesService = {
            findById: jest.fn(),
            updateRuleWithLogging: jest.fn(),
        } as unknown as jest.Mocked<IKodyRulesService>;

        mockCentralizedConfigPrService = {
            createMutationPullRequestIfEnabled: jest
                .fn()
                .mockResolvedValue({ mode: 'direct' }),
            resolveDirectoryGroupFolderName: jest.fn().mockResolvedValue(null),
        } as unknown as jest.Mocked<CentralizedConfigPrService>;

        mockDeleteRuleUseCase =
            {} as unknown as jest.Mocked<DeleteRuleInOrganizationByIdKodyRulesUseCase>;

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                KodyRulesTools,
                {
                    provide: CreateOrUpdateKodyRulesUseCase,
                    useValue: { scheduleDetectorCompile },
                },
                {
                    provide: KODY_RULES_SERVICE_TOKEN,
                    useValue: mockKodyRulesService,
                },
                {
                    provide: CentralizedConfigPrService,
                    useValue: mockCentralizedConfigPrService,
                },
                {
                    provide: DeleteRuleInOrganizationByIdKodyRulesUseCase,
                    useValue: mockDeleteRuleUseCase,
                },
            ],
        }).compile();

        tools = module.get<KodyRulesTools>(KodyRulesTools);
    });

    afterEach(() => {
        process.env.API_USER_INVITE_BASE_URL = previousBaseUrl;
    });

    const runUpdate = (overrides?: { teamId?: string }) =>
        tools.updateKodyRule().execute(
            {
                organizationId: 'org-1',
                ruleId: 'rule-789',
                kodyRule: {
                    title: 'Updated title',
                    teamId: overrides?.teamId ?? 'team-1',
                },
            } as any,
            undefined,
        );

    it('returns a link to the edit page and a message after a direct update', async () => {
        (mockKodyRulesService.findById as jest.Mock).mockResolvedValue({
            uuid: 'rule-789',
            title: 'Old title',
            rule: 'Some rule body',
            status: KodyRulesStatus.ACTIVE,
            repositoryId: 'repo-1',
        } as any);
        (
            mockKodyRulesService.updateRuleWithLogging as jest.Mock
        ).mockResolvedValue({
            uuid: 'rule-789',
            title: 'Updated title',
            rule: 'Some rule body',
            status: KodyRulesStatus.ACTIVE,
            repositoryId: 'repo-1',
        } as any);

        const result = await runUpdate();
        const structured = (result as any).structuredContent;

        expect(structured.success).toBe(true);
        expect(structured.link).toBe(
            'https://app.kodus.io/settings/code-review/repo-1/kody-rules/rule-789?tab=review-rules&teamId=team-1',
        );
        expect(structured.message).toMatch(/updated/i);
    });

    it('schedules only tenant and rule identifiers when the MCP edit contains a canary', async () => {
        const canary = 'SYNTHETIC_MCP_RULE_CONTENT_CANARY';
        const stored = {
            uuid: 'rule-789',
            repositoryId: 'repo-1',
            title: 'Policy',
            rule: canary,
            examples: [{ snippet: canary, isCorrect: false }],
            status: KodyRulesStatus.ACTIVE,
        };
        mockKodyRulesService.findById.mockResolvedValue(stored as any);
        mockKodyRulesService.updateRuleWithLogging.mockResolvedValue(stored);
        await tools.updateKodyRule().execute(
            {
                organizationId: 'org-1',
                ruleId: stored.uuid,
                kodyRule: {
                    rule: canary,
                    examples: stored.examples,
                    teamId: 'team-1',
                },
            },
            undefined,
        );

        expect(scheduleDetectorCompile.mock.calls).toStrictEqual([
            ['org-1', stored.uuid, 'team-1'],
        ]);
    });

    it('returns the PR URL as both prUrl and link in centralized-PR mode on update', async () => {
        (mockKodyRulesService.findById as jest.Mock).mockResolvedValue({
            uuid: 'rule-789',
            title: 'Old title',
            rule: 'Some rule body',
            status: KodyRulesStatus.ACTIVE,
            repositoryId: 'repo-1',
        } as any);
        mockCentralizedConfigPrService.createMutationPullRequestIfEnabled.mockResolvedValueOnce(
            {
                mode: 'centralized-pr',
                prUrl: 'https://github.com/org/repo/pull/99',
                message: 'Centralized config is enabled.',
            } as any,
        );

        const result = await runUpdate();
        const structured = (result as any).structuredContent;

        expect(scheduleDetectorCompile).not.toHaveBeenCalled();
        expect(structured.prUrl).toBe('https://github.com/org/repo/pull/99');
        expect(structured.link).toBe('https://github.com/org/repo/pull/99');
        expect(
            mockKodyRulesService.updateRuleWithLogging,
        ).not.toHaveBeenCalled();
    });

    it('returns success=false when the rule does not exist', async () => {
        (mockKodyRulesService.findById as jest.Mock).mockResolvedValue(null);

        const result = await runUpdate();
        const structured = (result as any).structuredContent;

        expect(structured.success).toBe(false);
        expect(structured.message).toMatch(/not found/i);
    });

    it('looks the rule up inside the requested organization only', async () => {
        (mockKodyRulesService.findById as jest.Mock).mockResolvedValue(null);

        await runUpdate();

        expect(mockKodyRulesService.findById).toHaveBeenCalledWith(
            'rule-789',
            'org-1',
        );
        expect(
            mockKodyRulesService.updateRuleWithLogging,
        ).not.toHaveBeenCalled();
    });
});

describe('KodyRulesTools rule listings', () => {
    let tools: KodyRulesTools;
    const findByOrganizationId = jest.fn();

    beforeEach(async () => {
        findByOrganizationId.mockReset();
        const module: TestingModule = await Test.createTestingModule({
            providers: [
                KodyRulesTools,
                {
                    provide: CreateOrUpdateKodyRulesUseCase,
                    useValue: { scheduleDetectorCompile: jest.fn() },
                },
                {
                    provide: KODY_RULES_SERVICE_TOKEN,
                    useValue: { findByOrganizationId },
                },
                { provide: CentralizedConfigPrService, useValue: {} },
                {
                    provide: DeleteRuleInOrganizationByIdKodyRulesUseCase,
                    useValue: {},
                },
            ],
        }).compile();
        tools = module.get(KodyRulesTools);
    });

    it.each([
        ['KODUS_GET_KODY_RULES', () => tools.getKodyRules(), {}],
        [
            'KODUS_GET_KODY_RULES_REPOSITORY',
            () => tools.getKodyRulesRepository(),
            { repositoryId: 'repo-1' },
        ],
    ])(
        '%s answers an organization that never saved a rule with an empty list',
        async (_name, tool, args) => {
            findByOrganizationId.mockResolvedValue(null);

            const result: any = await tool().execute(
                { organizationId: 'org-1', ...args } as any,
                undefined,
            );

            expect(result.isError).toBeFalsy();
            expect(result.structuredContent).toEqual({
                success: true,
                count: 0,
                data: [],
            });
        },
    );

    it.each([
        ['KODUS_GET_KODY_RULES', () => tools.getKodyRules(), {}],
        [
            'KODUS_GET_KODY_RULES_REPOSITORY',
            () => tools.getKodyRulesRepository(),
            { repositoryId: 'repo-1' },
        ],
    ])(
        '%s returns stored Date timestamps as ISO strings the output schema accepts',
        async (_name, tool, args) => {
            const createdAt = new Date('2026-10-01T10:00:00.000Z');
            const updatedAt = new Date('2026-10-02T11:30:00.000Z');
            findByOrganizationId.mockResolvedValue({
                rules: [
                    {
                        uuid: 'rule-1',
                        title: 'Avoid console.log',
                        status: KodyRulesStatus.ACTIVE,
                        repositoryId: 'repo-1',
                        createdAt,
                        updatedAt,
                    },
                ],
            });
            const definition = tool();

            const result: any = await definition.execute(
                { organizationId: 'org-1', ...args } as any,
                undefined,
            );

            expect(result.structuredContent.data[0]).toMatchObject({
                createdAt: '2026-10-01T10:00:00.000Z',
                updatedAt: '2026-10-02T11:30:00.000Z',
            });
            expect(() =>
                outputSchemaOf(definition).parse(result.structuredContent),
            ).not.toThrow();
        },
    );

    it.each([
        ['KODUS_GET_KODY_RULES', () => tools.getKodyRules(), {}],
        [
            'KODUS_GET_KODY_RULES_REPOSITORY',
            () => tools.getKodyRulesRepository(),
            { repositoryId: 'repo-1' },
        ],
    ])(
        '%s omits legacy null optional fields while preserving nullable fields',
        async (_name, tool, args) => {
            findByOrganizationId.mockResolvedValue({
                rules: [
                    {
                        uuid: 'rule-1',
                        title: 'Avoid console.log',
                        status: KodyRulesStatus.ACTIVE,
                        repositoryId: 'repo-1',
                        type: null,
                        path: null,
                        label: null,
                        examples: null,
                        scope: null,
                        createdAt: null,
                        updatedAt: null,
                        reason: null,
                        directoryId: null,
                    },
                ],
            });
            const definition = tool();
            const result: any = await definition.execute(
                { organizationId: 'org-1', ...args } as any,
                undefined,
            );

            expect(result.isError).toBeFalsy();
            expect(result.structuredContent.data[0]).toEqual(
                expect.objectContaining({
                    uuid: 'rule-1',
                    reason: null,
                    directoryId: null,
                }),
            );
            for (const key of [
                'type',
                'path',
                'label',
                'examples',
                'scope',
                'createdAt',
                'updatedAt',
            ]) {
                expect(result.structuredContent.data[0]).not.toHaveProperty(
                    key,
                );
            }
            expect(() =>
                outputSchemaOf(definition).parse(result.structuredContent),
            ).not.toThrow();
        },
    );
});

describe('KodyRulesTools: where a chat-written rule or memory was asked for', () => {
    const source = {
        platformType: 'GITHUB',
        repository: { id: '42', name: 'acme/ledger' },
        pullRequest: {
            number: 7,
            url: 'https://github.com/acme/ledger/pull/7',
        },
        comment: {
            id: '99',
            url: 'https://github.com/acme/ledger/pull/7#discussion_r99',
        },
        requestedBy: { login: 'dev', id: '1' },
    };
    const extraFrom = (
        principal: Parameters<typeof toMcpAuthInfo>[1],
        meta?: unknown,
    ) => ({
        authInfo: toMcpAuthInfo('token', principal),
        ...(meta === undefined
            ? {}
            : { _meta: { [CONVERSATION_SOURCE_META_KEY]: meta } }),
    });
    const service = { kind: 'service' as const, organizationId: 'org-1' };
    const teamKey = {
        kind: 'team-key' as const,
        organizationId: 'org-1',
        teamId: 'team-1',
    };

    let tools: KodyRulesTools;
    let kodyRulesService: jest.Mocked<IKodyRulesService>;
    let centralized: jest.Mocked<CentralizedConfigPrService>;

    beforeEach(() => {
        kodyRulesService = {
            createOrUpdate: jest.fn().mockResolvedValue({
                uuid: 'rule-1',
                status: KodyRulesStatus.PENDING,
                repositoryId: '42',
            }),
            createOrUpdateMemory: jest.fn().mockResolvedValue({
                rule: {
                    uuid: 'mem-1',
                    title: 't',
                    rule: 'r',
                    status: KodyRulesStatus.PENDING,
                    repositoryId: '42',
                },
                action: 'created',
                requiresApproval: true,
                link: 'https://app.kodus.io/x',
            }),
        } as unknown as jest.Mocked<IKodyRulesService>;
        centralized = {
            createMutationPullRequestIfEnabled: jest
                .fn()
                .mockResolvedValue({ mode: 'direct' }),
            resolveDirectoryGroupFolderName: jest.fn().mockResolvedValue(null),
        } as unknown as jest.Mocked<CentralizedConfigPrService>;
        tools = new KodyRulesTools(
            kodyRulesService,
            centralized,
            {} as never,
            { scheduleDetectorCompile: jest.fn() } as never,
        );
    });

    const createMemory = (extra: unknown) =>
        tools.createMemoryRule().execute(
            {
                organizationId: 'org-1',
                teamId: 'team-1',
                kodyRule: { title: 't', rule: 'r', repositoryId: '42' },
            } as any,
            extra,
        );
    const createRule = (extra: unknown) =>
        tools.createKodyRule().execute(
            {
                organizationId: 'org-1',
                kodyRule: {
                    title: 't',
                    rule: 'r',
                    severity: KodyRuleSeverity.MEDIUM,
                    scope: KodyRulesScope.PULL_REQUEST,
                    repositoryId: '42',
                    teamId: 'team-1',
                },
            } as any,
            extra,
        );
    const storedMemory = () =>
        kodyRulesService.createOrUpdateMemory.mock.calls[0][1];
    const storedRule = () =>
        kodyRulesService.createOrUpdate.mock.calls[0][1] as Partial<IKodyRule>;

    it("stores the source Kody's own conversation sent", async () => {
        await createMemory(extraFrom(service, source));
        await createRule(extraFrom(service, source));

        expect(storedMemory().conversationSource).toEqual(source);
        expect(storedRule().conversationSource).toEqual(source);
    });

    const warnings = () =>
        jest
            .spyOn(
                (tools as unknown as { logger: { warn: () => void } }).logger,
                'warn',
            )
            .mockImplementation(() => undefined);

    it('ignores a source sent with a team key: only Kody may name who asked', async () => {
        const warn = warnings();

        await createMemory(extraFrom(teamKey, source));
        await createRule(extraFrom(teamKey, source));

        expect(storedMemory()).not.toHaveProperty('conversationSource');
        expect(storedRule()).not.toHaveProperty('conversationSource');
        expect(warn.mock.calls).toEqual(
            ['KODUS_CREATE_MEMORY', 'KODUS_CREATE_KODY_RULE'].map((tool) => [
                {
                    message: 'Ignored a conversation source not sent by Kody',
                    context: 'KodyRulesTools',
                    metadata: {
                        tool,
                        organizationId: 'org-1',
                        teamId: 'team-1',
                        repositoryId: '42',
                        principalKind: 'team-key',
                    },
                },
            ]),
        );
    });

    it('ignores a source that does not parse', async () => {
        const warn = warnings();

        await createMemory(
            extraFrom(service, {
                ...source,
                comment: { id: '99', url: 'javascript:alert(1)' },
            }),
        );

        expect(storedMemory()).not.toHaveProperty('conversationSource');
        expect(warn.mock.calls).toEqual([
            [
                {
                    message:
                        'Ignored a conversation source that does not parse',
                    context: 'KodyRulesTools',
                    metadata: {
                        tool: 'KODUS_CREATE_MEMORY',
                        organizationId: 'org-1',
                        teamId: 'team-1',
                        repositoryId: '42',
                        principalKind: 'service',
                        issues: [
                            { path: 'comment.url', code: 'invalid_format' },
                        ],
                    },
                },
            ],
        ]);
    });

    it('writes as before when no source came', async () => {
        await createMemory(extraFrom(service));
        await createRule(undefined);

        expect(storedMemory()).not.toHaveProperty('conversationSource');
        expect(storedRule()).not.toHaveProperty('conversationSource');
    });

    it('hands the source to the centralized config PR, where a chat rule is all that is written', async () => {
        centralized.createMutationPullRequestIfEnabled.mockResolvedValueOnce({
            mode: 'centralized-pr',
            prUrl: 'https://github.com/acme/config/pull/3',
            message: 'Centralized config is enabled.',
        } as any);

        await createRule(extraFrom(service, source));

        const request =
            centralized.createMutationPullRequestIfEnabled.mock.calls[0][0];
        expect(request.description).toBe(
            'This pull request proposes a centralized Kody configuration change.\n\n' +
                'Asked by `dev` on `acme/ledger#7` in [this comment](https://github.com/acme/ledger/pull/7#discussion_r99).',
        );
        expect(kodyRulesService.createOrUpdate).not.toHaveBeenCalled();
    });
});
