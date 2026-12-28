import {
    ForbiddenException,
    NotFoundException,
    UnauthorizedException,
} from '@nestjs/common';

import { McpPrincipal, toMcpAuthInfo } from './mcp-principal';
import { McpToolAuthorizer } from './mcp-tool-authorizer.service';

const teamOrganizations: Record<string, string> = {
    'team-1': 'org-1',
    'team-2': 'org-1',
    'foreign-team': 'victim-org',
};

const extraFor = (principal: McpPrincipal) => ({
    authInfo: toMcpAuthInfo('token', principal),
});
const service = extraFor({ kind: 'service', organizationId: 'org-1' });
const teamKey = (capabilities: string[] = []) =>
    extraFor({
        kind: 'team-key',
        organizationId: 'org-1',
        teamId: 'team-1',
        config: { capabilities: capabilities as any },
    });

describe('McpToolAuthorizer', () => {
    const findIntegrationConfigFormatted = jest.fn(
        async (_key: string, at: { organizationId: string; teamId: string }) =>
            at.organizationId === 'org-1' && at.teamId === 'team-1'
                ? [
                      { id: 42, name: 'api', organizationName: 'acme' },
                      { id: '43', name: 'web', full_name: 'acme/web' },
                  ]
                : [],
    );
    const authorizer = new McpToolAuthorizer(
        {
            findOneOrganizationIdByTeamId: jest.fn(
                async (teamId: string) => teamOrganizations[teamId],
            ),
        } as any,
        { findIntegrationConfigFormatted } as any,
    );

    it('rejects a call without an authenticated principal', async () => {
        await expect(
            authorizer.authorize('KODUS_GET_KODY_RULES', {}, {}),
        ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('fills the organization from the credential when absent', async () => {
        await expect(
            authorizer.authorize(
                'KODUS_DELETE_KODY_ISSUE',
                { issueId: 'i-1' },
                service,
            ),
        ).resolves.toEqual({ issueId: 'i-1', organizationId: 'org-1' });
    });

    it('rejects an organization different from the credential', async () => {
        await expect(
            authorizer.authorize(
                'KODUS_GET_KODY_RULES',
                { organizationId: 'victim-org' },
                service,
            ),
        ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it.each([
        ['top-level teamId', { teamId: 'foreign-team' }],
        ['kodyRule.teamId', { kodyRule: { teamId: 'foreign-team' } }],
        ['an unknown team', { teamId: 'missing' }],
    ])(
        'rejects a service call naming %s outside the organization',
        async (_l, args) => {
            await expect(
                authorizer.authorize('KODUS_LIST_REPOSITORIES', args, service),
            ).rejects.toBeInstanceOf(NotFoundException);
        },
    );

    it('lets a service call name any team of its organization', async () => {
        await expect(
            authorizer.authorize(
                'KODUS_LIST_REPOSITORIES',
                { teamId: 'team-2' },
                service,
            ),
        ).resolves.toEqual({ teamId: 'team-2', organizationId: 'org-1' });
    });

    it('keeps a team key on its own team, even inside the same organization', async () => {
        await expect(
            authorizer.authorize(
                'KODUS_LIST_REPOSITORIES',
                { teamId: 'team-2' },
                teamKey(),
            ),
        ).rejects.toBeInstanceOf(NotFoundException);
        await expect(
            authorizer.authorize(
                'KODUS_LIST_REPOSITORIES',
                { teamId: 'team-1' },
                teamKey(),
            ),
        ).resolves.toEqual({ teamId: 'team-1', organizationId: 'org-1' });
    });

    it.each([
        'KODUS_CREATE_KODY_RULE',
        'KODUS_UPDATE_KODY_RULE',
        'KODUS_DELETE_KODY_RULE',
        'KODUS_CREATE_MEMORY',
    ])('requires kodyRules:manage on a team key for %s', async (tool) => {
        await expect(
            authorizer.authorize(tool, { ruleId: 'r-1' }, teamKey()),
        ).rejects.toBeInstanceOf(ForbiddenException);
        await expect(
            authorizer.authorize(
                tool,
                { ruleId: 'r-1' },
                teamKey(['kodyRules:manage']),
            ),
        ).resolves.toEqual({
            ruleId: 'r-1',
            organizationId: 'org-1',
            teamId: 'team-1',
        });
        await expect(
            authorizer.authorize(tool, { ruleId: 'r-1' }, service),
        ).resolves.toEqual({ ruleId: 'r-1', organizationId: 'org-1' });
    });

    it.each([
        ['omitted', { foo: 'bar' }],
        ['undefined', { foo: 'bar', teamId: undefined }],
        ['null', { foo: 'bar', teamId: null }],
        ['empty string', { foo: 'bar', teamId: '' }],
    ])(
        "fills a team key's teamId from the credential when it is %s",
        async (_label, args) => {
            // The tenant boundary has a single owner: the wrapper no longer
            // rewrites tenant fields, so filling a missing teamId for a team key
            // lives here. A supplied teamId is validated (above), never replaced.
            await expect(
                authorizer.authorize(
                    'KODUS_LIST_REPOSITORIES',
                    args,
                    teamKey(),
                ),
            ).resolves.toMatchObject({
                foo: 'bar',
                organizationId: 'org-1',
                teamId: 'team-1',
            });
        },
    );

    it('does not add a teamId for a service call that omits it', async () => {
        const result = await authorizer.authorize(
            'KODUS_LIST_REPOSITORIES',
            { foo: 'bar' },
            service,
        );
        expect(result).toEqual({ foo: 'bar', organizationId: 'org-1' });
        // The key must be absent, not present-and-undefined (toEqual ignores
        // undefined, so assert ownership explicitly).
        expect(Object.prototype.hasOwnProperty.call(result, 'teamId')).toBe(
            false,
        );
    });

    describe('a team key names only the repositories of its team', () => {
        it.each([
            [
                'KODUS_GET_REPOSITORY_CONTENT',
                { repository: { id: '42', name: 'api' }, filePath: 'a' },
            ],
            [
                'KODUS_GET_REPOSITORY_FILES',
                { repository: { name: 'acme/api' } },
            ],
            [
                'KODUS_LIST_PULL_REQUESTS',
                { filters: { repository: { id: '43', name: 'web' } } },
            ],
            [
                'KODUS_LIST_ISSUES',
                { repository: { owner: 'acme', name: 'web' } },
            ],
            ['KODUS_FIND_MEMORIES', { repositoryId: '43' }],
            ['KODUS_GET_KODY_RULES', { kodyRule: { repositoryId: 'global' } }],
        ])('%s on one of them goes through', async (tool, args) => {
            await expect(
                authorizer.authorize(tool, args, teamKey()),
            ).resolves.toMatchObject(args);
        });

        it.each([
            [
                'another repository the connection reaches',
                'KODUS_GET_REPOSITORY_CONTENT',
                { repository: { id: 'payments', name: 'payments' } },
            ],
            [
                'a listed id with another name',
                'KODUS_GET_REPOSITORY_CONTENT',
                { repository: { id: '42', name: 'payments' } },
            ],
            [
                'a listed name under another owner',
                'KODUS_LIST_ISSUES',
                { repository: { owner: 'other', name: 'web' } },
            ],
            [
                'another repository in a filter',
                'KODUS_LIST_PULL_REQUESTS',
                { filters: { repository: { id: '99', name: 'payments' } } },
            ],
            [
                'another repository by name',
                'KODUS_LIST_KODY_ISSUES',
                { repositoryName: 'payments' },
            ],
            [
                'another repository by id',
                'KODUS_FIND_MEMORIES',
                { repositoryId: '99' },
            ],
        ])('%s is refused', async (_label, tool, args) => {
            await expect(
                authorizer.authorize(tool, args, teamKey()),
            ).rejects.toBeInstanceOf(NotFoundException);
        });

        it('reads the list of its own team', async () => {
            findIntegrationConfigFormatted.mockClear();
            await authorizer.authorize(
                'KODUS_GET_REPOSITORY_CONTENT',
                { repository: { id: '42', name: 'api' } },
                teamKey(),
            );
            expect(findIntegrationConfigFormatted).toHaveBeenCalledWith(
                expect.anything(),
                { organizationId: 'org-1', teamId: 'team-1' },
            );
        });

        it('a team with no repository listed names none', async () => {
            findIntegrationConfigFormatted.mockResolvedValueOnce(
                undefined as any,
            );
            await expect(
                authorizer.authorize(
                    'KODUS_GET_REPOSITORY_CONTENT',
                    { repository: { id: '42', name: 'api' } },
                    teamKey(),
                ),
            ).rejects.toBeInstanceOf(NotFoundException);
        });
    });

    describe('a service token signed for some repositories', () => {
        const scoped = extraFor({
            kind: 'service',
            organizationId: 'org-1',
            repositories: [{ id: '42', names: ['api', 'acme/api'] }],
        });

        it.each([
            [
                'KODUS_GET_REPOSITORY_CONTENT',
                { repository: { id: '42', name: 'api' } },
            ],
            [
                'KODUS_LIST_PULL_REQUESTS',
                { filters: { repository: { id: '42', name: 'api' } } },
            ],
            [
                'KODUS_LIST_ISSUES',
                { repository: { owner: 'acme', name: 'api' } },
            ],
            ['KODUS_CREATE_MEMORY', { kodyRule: { repositoryId: '42' } }],
            ['KODUS_CREATE_MEMORY', { kodyRule: { repositoryId: 'global' } }],
            ['KODUS_GET_KODY_RULES', {}],
        ])('%s on one of them goes through', async (tool, args) => {
            await expect(
                authorizer.authorize(tool, args, scoped),
            ).resolves.toMatchObject(args);
        });

        it.each([
            [
                'KODUS_GET_REPOSITORY_CONTENT',
                { repository: { id: 'payments', name: 'payments' } },
            ],
            [
                'KODUS_GET_REPOSITORY_CONTENT',
                { repository: { id: '42', name: 'payments' } },
            ],
            [
                'KODUS_LIST_ISSUES',
                { repository: { owner: 'acme', name: 'web' } },
            ],
            ['KODUS_CREATE_KODY_RULE', { kodyRule: { repositoryId: '43' } }],
        ])('%s on another is refused', async (tool, args) => {
            await expect(
                authorizer.authorize(tool, args, scoped),
            ).rejects.toBeInstanceOf(NotFoundException);
        });

        it.each([
            ['KODUS_LIST_REPOSITORIES', {}],
            ['KODUS_LIST_PULL_REQUESTS', { filters: { state: 'opened' } }],
            ['KODUS_LIST_COMMITS', {}],
            ['KODUS_LIST_KODY_ISSUES', {}],
        ])(
            '%s with no repository named is refused: it would list every one',
            async (tool, args) => {
                await expect(
                    authorizer.authorize(tool, args, scoped),
                ).rejects.toBeInstanceOf(ForbiddenException);
            },
        );

        it('a scope that holds nothing names no repository', async () => {
            const none = extraFor({
                kind: 'service',
                organizationId: 'org-1',
                repositories: [],
            });
            await expect(
                authorizer.authorize(
                    'KODUS_GET_REPOSITORY_CONTENT',
                    { repository: { id: '42', name: 'api' } },
                    none,
                ),
            ).rejects.toBeInstanceOf(NotFoundException);
        });

        it('a token signed for the whole organization names any of its repositories', async () => {
            findIntegrationConfigFormatted.mockClear();
            await expect(
                authorizer.authorize(
                    'KODUS_GET_REPOSITORY_CONTENT',
                    { repository: { id: 'payments', name: 'payments' } },
                    service,
                ),
            ).resolves.toMatchObject({ organizationId: 'org-1' });
            expect(findIntegrationConfigFormatted).not.toHaveBeenCalled();
        });
    });
});
