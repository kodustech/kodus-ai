import { IssueStatus } from '@libs/core/infrastructure/config/types/general/issues.type';
import { LabelType } from '@libs/common/utils/codeManagement/labels';
import { DeleteRuleInOrganizationByIdKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/delete-rule-in-organization-by-id.use-case';

import { KodyIssuesTools } from '../tools/kodyIssues.tools';
import { KodyRulesTools } from '../tools/kodyRules.tools';
import { McpToolDefinition } from '../types/mcp-tool.interface';
import { McpPrincipal, toMcpAuthInfo } from './mcp-principal';
import { repositoryReach } from './mcp-repository-reach';
import { McpToolAuthorizer } from './mcp-tool-authorizer.service';

// The team's workspace lists `api` (42) and `web` (43); `payments` (99) is a
// repository of another team of the same organization.
const extraFor = (principal: McpPrincipal) => ({
    authInfo: toMcpAuthInfo('token', principal),
});
const wholeOrganization = extraFor({
    kind: 'service',
    organizationId: 'org-1',
});
const signedForApi = extraFor({
    kind: 'service',
    organizationId: 'org-1',
    repositories: [{ id: '42', names: ['api', 'acme/api'] }],
});
const teamKey = extraFor({
    kind: 'team-key',
    organizationId: 'org-1',
    teamId: 'team-1',
    config: { capabilities: ['kodyRules:manage'] as any },
});

const authorizer = new McpToolAuthorizer(
    { findOneOrganizationIdByTeamId: jest.fn(async () => 'org-1') } as any,
    {
        findIntegrationConfigFormatted: jest.fn(async () => [
            { id: 42, name: 'api', organizationName: 'acme' },
            { id: '43', name: 'web', organizationName: 'acme' },
        ]),
    } as any,
);

/** A call as the server makes it: the authorizer first, then the tool. */
const call = async (
    tool: McpToolDefinition,
    args: Record<string, unknown>,
    extra: unknown,
): Promise<any> =>
    tool.execute(
        (await authorizer.authorize(tool.name, args, extra)) as any,
        extra,
    );

const rule = (uuid: string, repositoryId?: string) => ({
    uuid,
    title: uuid,
    rule: 'text',
    status: 'active',
    type: 'standard',
    ...(repositoryId !== undefined && { repositoryId }),
});
const rules = [
    rule('rule-api', '42'),
    rule('rule-web', '43'),
    rule('rule-payments', '99'),
    rule('rule-global', 'global'),
    rule('rule-unset'),
];

describe('the Kody Rules a credential reaches', () => {
    const kodyRulesService = {
        findByOrganizationId: jest.fn(async () => ({ rules })),
        findById: jest.fn(
            async (uuid: string) => rules.find((r) => r.uuid === uuid) ?? null,
        ),
        updateRuleWithLogging: jest.fn(async (_at: unknown, changed: any) => ({
            ...rules.find((r) => r.uuid === changed.uuid),
            ...changed,
        })),
        deleteRuleWithLogging: jest.fn(async () => true),
        createOrUpdateMemory: jest.fn(async (..._args: unknown[]) => null),
        findMemories: jest.fn(async () =>
            rules.map((r) => ({
                uuid: r.uuid,
                title: r.title,
                rule: r.rule,
                repositoryId: (r as any).repositoryId ?? 'global',
            })),
        ),
    };
    const centralized = {
        resolveDirectoryGroupFolderName: jest.fn(async () => null),
        createMutationPullRequestIfEnabled: jest.fn(async () => ({
            mode: 'direct',
        })),
        scopeToRepositoryConnection: jest.fn(async (at: unknown) => at),
    };
    const authorization = { ensure: jest.fn() };
    const tools = new KodyRulesTools(
        kodyRulesService as any,
        centralized as any,
        new DeleteRuleInOrganizationByIdKodyRulesUseCase(
            kodyRulesService as any,
            centralized as any,
            authorization as any,
            { kodyRuleChanged: jest.fn() } as any,
            {
                findOneOrganizationIdByTeamId: jest.fn(async () => 'org-1'),
            } as any,
        ),
        { scheduleDetectorCompile: jest.fn() } as any,
    );

    beforeEach(() => jest.clearAllMocks());

    const listed = async (extra: unknown) =>
        (
            await call(tools.getKodyRules(), {}, extra)
        ).structuredContent.data.map((r: any) => r.uuid);

    it('a credential signed for one repository lists its rules and the ones of every repository', async () => {
        expect(await listed(signedForApi)).toEqual([
            'rule-api',
            'rule-global',
            'rule-unset',
        ]);
    });

    it("a team key lists the rules of its team's repositories and the ones of every repository", async () => {
        expect(await listed(teamKey)).toEqual([
            'rule-api',
            'rule-web',
            'rule-global',
            'rule-unset',
        ]);
    });

    it('a credential signed for the whole organization lists every rule', async () => {
        expect(await listed(wholeOrganization)).toEqual(
            rules.map((r) => r.uuid),
        );
    });

    it.each([
        ['signed for one repository', 'rule-web', signedForApi],
        ['signed for one repository', 'rule-payments', signedForApi],
        [
            'signed for one repository, a global rule',
            'rule-global',
            signedForApi,
        ],
        [
            'signed for one repository, a rule with no repository',
            'rule-unset',
            signedForApi,
        ],
        ['a team key', 'rule-payments', teamKey],
        [
            'signed for one repository, a rule that does not exist',
            'x',
            signedForApi,
        ],
    ])(
        'a rule is changed only through a repository the credential reaches (%s, %s)',
        async (_label, ruleId, extra) => {
            const tool = tools.updateKodyRule();
            const result = await call(
                tool,
                { ruleId, kodyRule: { rule: 'changed' } },
                extra,
            );
            // The MCP server checks every non-error result against the
            // tool's output schema; a refusal must not fail that check.
            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain(
                `Rule with ID ${ruleId} not found.`,
            );
            expect(
                (tool.outputSchema as any).safeParse({
                    success: false,
                    count: 0,
                    data: { uuid: ruleId },
                    message: 'not found',
                }).success,
            ).toBe(false);
            expect(
                kodyRulesService.updateRuleWithLogging,
            ).not.toHaveBeenCalled();
            expect(
                centralized.createMutationPullRequestIfEnabled,
            ).not.toHaveBeenCalled();
        },
    );

    it.each([
        ['signed for one repository, its rule', 'rule-api', signedForApi],
        ['a team key, a global rule', 'rule-global', teamKey],
        ['a team key, a rule of its team', 'rule-web', teamKey],
        ['a team key, a rule with no repository', 'rule-unset', teamKey],
        [
            'the whole organization, any rule',
            'rule-payments',
            wholeOrganization,
        ],
    ])('a rule within reach is changed (%s)', async (_label, ruleId, extra) => {
        const result = await call(
            tools.updateKodyRule(),
            { ruleId, kodyRule: { rule: 'changed' } },
            extra,
        );
        expect(result.structuredContent.success).toBe(true);
        expect(kodyRulesService.updateRuleWithLogging).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['signed for one repository', 'rule-web', signedForApi],
        ['signed for one repository', 'rule-payments', signedForApi],
        [
            'signed for one repository, a global rule',
            'rule-global',
            signedForApi,
        ],
        [
            'signed for one repository, a rule with no repository',
            'rule-unset',
            signedForApi,
        ],
        ['a team key', 'rule-payments', teamKey],
        [
            'signed for one repository, a rule that does not exist',
            'x',
            signedForApi,
        ],
    ])(
        'a rule is deleted only through a repository the credential reaches (%s, %s)',
        async (_label, ruleId, extra) => {
            const result = await call(
                tools.deleteKodyRule(),
                { ruleId },
                extra,
            );
            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('Rule not found');
            expect(
                kodyRulesService.deleteRuleWithLogging,
            ).not.toHaveBeenCalled();
            expect(
                centralized.createMutationPullRequestIfEnabled,
            ).not.toHaveBeenCalled();
        },
    );

    it.each([
        ['signed for one repository, its rule', 'rule-api', signedForApi],
        ['a team key, a global rule', 'rule-global', teamKey],
        ['a team key, a rule of its team', 'rule-web', teamKey],
        [
            'the whole organization, any rule',
            'rule-payments',
            wholeOrganization,
        ],
    ])('a rule within reach is deleted (%s)', async (_label, ruleId, extra) => {
        const result = await call(tools.deleteKodyRule(), { ruleId }, extra);
        expect(result.structuredContent.success).toBe(true);
        expect(kodyRulesService.deleteRuleWithLogging).toHaveBeenCalledWith(
            expect.objectContaining({ organizationId: 'org-1' }),
            ruleId,
            expect.anything(),
        );
    });

    it('a search for memories with no repository named keeps to the reach', async () => {
        const found = async (extra: unknown) =>
            (
                await call(
                    tools.findMemoriesRule(),
                    { teamId: 'team-1' },
                    extra,
                )
            ).structuredContent.data.map((m: any) => m.uuid);

        expect(await found(signedForApi)).toEqual([
            'rule-api',
            'rule-global',
            'rule-unset',
        ]);
        expect(await found(teamKey)).toEqual([
            'rule-api',
            'rule-web',
            'rule-global',
            'rule-unset',
        ]);
        expect(await found(wholeOrganization)).toHaveLength(rules.length);
    });
    it('a new memory is compared with the stored memories the credential reaches', async () => {
        const memory = {
            teamId: 'team-1',
            kodyRule: { title: 't', rule: 'r', repositoryId: '42' },
        };
        const comparedWith = async (extra: unknown) => {
            kodyRulesService.createOrUpdateMemory.mockClear();
            await call(tools.createMemoryRule(), memory, extra);
            const [call0] = kodyRulesService.createOrUpdateMemory.mock.calls;
            const comparable = call0[3] as
                ((stored: unknown) => boolean) | undefined;
            return comparable
                ? rules.filter(comparable).map((r) => r.uuid)
                : call0.length;
        };

        // Only the memories it may write for, not the ones of every repository.
        expect(await comparedWith(signedForApi)).toEqual(['rule-api']);
        expect(await comparedWith(teamKey)).toEqual([
            'rule-api',
            'rule-web',
            'rule-global',
            'rule-unset',
        ]);
        // Every memory of the organization: the call is the one made before.
        expect(await comparedWith(wholeOrganization)).toBe(3);
    });
});

describe('the rules and memories a credential limited to some repositories writes', () => {
    const kodyRulesService = {
        createOrUpdate: jest.fn(async (_at: unknown, rule: any) => ({
            ...rule,
            uuid: 'new-rule',
        })),
        createOrUpdateMemory: jest.fn(async (..._args: unknown[]) => null),
    };
    const centralized = {
        resolveDirectoryGroupFolderName: jest.fn(async () => null),
        createMutationPullRequestIfEnabled: jest.fn(async () => ({
            mode: 'direct',
        })),
    };
    const tools = new KodyRulesTools(
        kodyRulesService as any,
        centralized as any,
        {} as any,
        { scheduleDetectorCompile: jest.fn() } as any,
    );
    const signedForTwo = extraFor({
        kind: 'service',
        organizationId: 'org-1',
        repositories: [
            { id: '42', names: ['api', 'acme/api'] },
            { id: '43', names: ['web', 'acme/web'] },
        ],
    });
    const newRule = (repositoryId?: string) => ({
        teamId: 'team-1',
        kodyRule: {
            title: 't',
            rule: 'r',
            severity: 'medium',
            scope: 'file',
            ...(repositoryId !== undefined && { repositoryId }),
        },
    });
    const writtenFor = () =>
        (kodyRulesService.createOrUpdate.mock.calls[0] as any)[1].repositoryId;

    beforeEach(() => jest.clearAllMocks());

    it('a rule with no repository is written for the only repository the credential reaches', async () => {
        await call(tools.createKodyRule(), newRule(), signedForApi);
        expect(writtenFor()).toBe('42');
    });

    it.each(['global', ''])(
        'a rule for %j is written for the only repository the credential reaches',
        async (repositoryId) => {
            await call(
                tools.createKodyRule(),
                newRule(repositoryId),
                signedForApi,
            );
            expect(writtenFor()).toBe('42');
        },
    );

    it('a rule with no repository is refused when the credential reaches several', async () => {
        const result = await call(
            tools.createKodyRule(),
            newRule(),
            signedForTwo,
        );
        expect(result.isError).toBe(true);
        expect(kodyRulesService.createOrUpdate).not.toHaveBeenCalled();
    });

    it('a rule is written for a repository the credential reaches', async () => {
        await call(tools.createKodyRule(), newRule('43'), signedForTwo);
        expect(writtenFor()).toBe('43');
    });

    it('a rule is refused for a repository outside the reach', async () => {
        await expect(
            call(tools.createKodyRule(), newRule('99'), signedForApi),
        ).rejects.toThrow('Repository not found');
        expect(kodyRulesService.createOrUpdate).not.toHaveBeenCalled();
    });

    it('a credential with no repository limit still defaults to the whole organization', async () => {
        await call(tools.createKodyRule(), newRule(), wholeOrganization);
        expect(writtenFor()).toBe('global');
        jest.clearAllMocks();
        await call(tools.createKodyRule(), newRule(), teamKey);
        expect(writtenFor()).toBe('global');
    });

    it('a memory follows the same rule', async () => {
        const memory = (repositoryId?: string) => ({
            teamId: 'team-1',
            kodyRule: {
                title: 't',
                rule: 'r',
                ...(repositoryId !== undefined && { repositoryId }),
            },
        });
        const memoryFor = () =>
            (kodyRulesService.createOrUpdateMemory.mock.calls[0] as any)[1]
                .repositoryId;

        await call(tools.createMemoryRule(), memory(), signedForApi);
        expect(memoryFor()).toBe('42');

        jest.clearAllMocks();
        const refused = await call(
            tools.createMemoryRule(),
            memory('global'),
            signedForTwo,
        );
        expect(refused.isError).toBe(true);
        expect(kodyRulesService.createOrUpdateMemory).not.toHaveBeenCalled();

        await call(tools.createMemoryRule(), memory(), wholeOrganization);
        expect(memoryFor()).toBe('global');
    });

    it('a rule is not moved to every repository', async () => {
        const stored = {
            uuid: 'rule-api',
            title: 't',
            rule: 'r',
            status: 'active',
            repositoryId: '42',
        };
        const service = {
            findById: jest.fn(async () => stored),
            updateRuleWithLogging: jest.fn(async (_a: unknown, r: any) => r),
        };
        const updating = new KodyRulesTools(
            service as any,
            centralized as any,
            {} as any,
            { scheduleDetectorCompile: jest.fn() } as any,
        );
        const result = await call(
            updating.updateKodyRule(),
            { ruleId: 'rule-api', kodyRule: { repositoryId: 'global' } },
            signedForTwo,
        );
        expect(result.isError).toBe(true);
        expect(service.updateRuleWithLogging).not.toHaveBeenCalled();
    });
});

describe('the Kody Issues a credential reaches', () => {
    const issue = (uuid: string, id: string | number) => ({
        uuid,
        organizationId: 'org-1',
        repository: { id, name: `name-of-${id}` },
    });
    const issues = [
        issue('issue-api', '42'),
        issue('issue-api-numeric-id', 42),
        issue('issue-web', '43'),
        issue('issue-payments', '99'),
        { uuid: 'issue-no-repository', organizationId: 'org-1' },
    ];
    const issuesService = {
        findById: jest.fn(
            async (id: string) => issues.find((i) => i.uuid === id) ?? null,
        ),
        findByFilters: jest.fn(async () => []),
        updateStatus: jest.fn(async (uuid: string) => ({ uuid })),
        updateLabel: jest.fn(async (uuid: string) => ({ uuid })),
    };
    const tools = new KodyIssuesTools(issuesService as any, {} as any);

    const byId: Record<
        string,
        (issueId: string, extra: unknown) => Promise<any>
    > = {
        details: (issueId, extra) =>
            call(tools.getKodyIssueDetails(), { issueId }, extra),
        status: (issueId, extra) =>
            call(
                tools.updateKodyIssueStatus(),
                { issueId, status: IssueStatus.RESOLVED },
                extra,
            ),
        category: (issueId, extra) =>
            call(
                tools.updateKodyIssueCategory(),
                { issueId, label: Object.values(LabelType)[0] },
                extra,
            ),
        dismiss: (issueId, extra) =>
            call(tools.deleteKodyIssue(), { issueId }, extra),
    };
    const tool = Object.keys(byId);
    const each = <T extends unknown[]>(rows: T[]) =>
        tool.flatMap((name) => rows.map((row) => [name, ...row] as const));

    beforeEach(() => jest.clearAllMocks());

    it.each(
        each([
            ['signed for one repository', 'issue-web', signedForApi],
            ['signed for one repository', 'issue-payments', signedForApi],
            ['signed for one repository', 'issue-no-repository', signedForApi],
            ['a team key', 'issue-payments', teamKey],
            ['a team key', 'issue-no-repository', teamKey],
        ]),
    )(
        '%s answers like a missing issue outside the reach (%s, %s)',
        async (name, _label, issueId, extra) => {
            const result = await byId[name](issueId, extra);
            expect(result.structuredContent.success).toBe(false);
            expect(result.structuredContent.data ?? null).toBeNull();
            expect(issuesService.updateStatus).not.toHaveBeenCalled();
            expect(issuesService.updateLabel).not.toHaveBeenCalled();
        },
    );

    it.each(
        each([
            ['signed for one repository', 'issue-api', signedForApi],
            ['an id stored as a number', 'issue-api-numeric-id', signedForApi],
            ['a team key', 'issue-web', teamKey],
            ['the whole organization', 'issue-payments', wholeOrganization],
            [
                'the whole organization',
                'issue-no-repository',
                wholeOrganization,
            ],
        ]),
    )(
        '%s works on an issue within reach (%s, %s)',
        async (name, _label, issueId, extra) => {
            const result = await byId[name](issueId, extra);
            expect(result.structuredContent.success).toBe(true);
        },
    );

    it("a team key lists the issues of its team's repositories", async () => {
        await call(tools.listKodyIssues(), {}, teamKey);
        expect(issuesService.findByFilters).toHaveBeenCalledWith({
            'organizationId': 'org-1',
            'repository.id': { $in: ['42', 42, '43', 43] },
        });
    });

    it('a credential signed for one repository lists that repository by its id, whatever name the call gives', async () => {
        await call(
            tools.listKodyIssues(),
            { repositoryName: 'api' },
            signedForApi,
        );
        expect(issuesService.findByFilters).toHaveBeenCalledWith({
            'organizationId': 'org-1',
            'repository.name': 'api',
            'repository.id': { $in: ['42', 42] },
        });
    });

    it('a credential signed for the whole organization lists with the filters of the call alone', async () => {
        await call(tools.listKodyIssues(), {}, wholeOrganization);
        expect(issuesService.findByFilters).toHaveBeenCalledWith({
            organizationId: 'org-1',
        });
    });
});

describe('repositoryReach', () => {
    it('a tool called in-process, with no credential, is not narrowed', async () => {
        const reach = await repositoryReach({}, undefined);
        expect(reach.ids).toBeUndefined();
        expect(reach.holds('99')).toBe(true);
    });

    it('a call with a credential that did not come through the authorizer reaches what the credential says', async () => {
        const signed = await repositoryReach({}, signedForApi);
        expect(signed.ids).toEqual(['42']);
        expect(signed.holds('99')).toBe(false);

        const key = await repositoryReach({}, teamKey);
        expect(key.ids).toEqual([]);
        expect(key.holds('42')).toBe(false);
        expect(key.holdsRule('global')).toBe(true);
    });

    it("reads a team key's repositories once for a call, and only when a tool asks", async () => {
        const findIntegrationConfigFormatted = jest.fn(async () => [
            { id: '42', name: 'api' },
        ]);
        const own = new McpToolAuthorizer(
            {} as any,
            { findIntegrationConfigFormatted } as any,
        );
        const args = await own.authorize('KODUS_GET_KODY_RULES', {}, teamKey);
        expect(findIntegrationConfigFormatted).not.toHaveBeenCalled();

        const [first, second] = await Promise.all([
            repositoryReach(args, teamKey),
            repositoryReach(args, teamKey),
        ]);
        expect(first).toBe(second);
        expect(first.ids).toEqual(['42']);
        expect(findIntegrationConfigFormatted).toHaveBeenCalledTimes(1);
    });
});
