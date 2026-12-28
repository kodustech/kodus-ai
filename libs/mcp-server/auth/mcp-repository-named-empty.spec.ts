import { ForbiddenException, NotFoundException } from '@nestjs/common';

import { CodeManagementTools } from '../tools/codeManagement.tools';
import { McpToolDefinition } from '../types/mcp-tool.interface';
import { McpPrincipal, toMcpAuthInfo } from './mcp-principal';
import { McpToolAuthorizer } from './mcp-tool-authorizer.service';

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

describe('a repository named with its name left empty', () => {
    const getCommits = jest.fn(async () => []);
    const tools = new CodeManagementTools({ getCommits } as any);

    beforeEach(() => jest.clearAllMocks());

    it.each([
        ['KODUS_LIST_COMMITS', { repository: { id: '42', name: '' } }],
        [
            'KODUS_LIST_PULL_REQUESTS',
            { filters: { repository: { id: '42', name: '' } } },
        ],
        [
            'KODUS_GET_REPOSITORY_CONTENT',
            { repository: { id: '42', name: '' } },
        ],
        ['KODUS_GET_REPOSITORY_FILES', { repository: { id: 42, name: '' } }],
    ])(
        '%s %j names no repository of a credential bound to some',
        async (name, args) => {
            for (const extra of [signedForApi, teamKey]) {
                await expect(
                    authorizer.authorize(name, args, extra),
                ).rejects.toBeInstanceOf(NotFoundException);
            }
        },
    );

    it('a repository given by its name alone is still the one of that name', async () => {
        const args = { repository: { id: '', name: 'api' } };
        for (const extra of [signedForApi, teamKey]) {
            await expect(
                authorizer.authorize('KODUS_LIST_COMMITS', args, extra),
            ).resolves.toMatchObject(args);
        }
    });

    it('with every identity empty it names nothing: a listing stays as with no repository', async () => {
        const args = { repository: { id: '', name: '' } };
        await expect(
            authorizer.authorize('KODUS_LIST_COMMITS', args, signedForApi),
        ).rejects.toBeInstanceOf(ForbiddenException);
        await expect(
            authorizer.authorize('KODUS_LIST_COMMITS', args, teamKey),
        ).resolves.toMatchObject(args);
    });

    it('the commits of a repository given by its id alone are not the commits of every repository', async () => {
        const result = await call(
            tools.listCommits(),
            { teamId: 'team-1', repository: { id: '42', name: '' } },
            wholeOrganization,
        );
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('Repository name is required');
        expect(getCommits).not.toHaveBeenCalled();
    });

    it('the commits of a named repository, and of all when none is named, are listed as before', async () => {
        await call(
            tools.listCommits(),
            { teamId: 'team-1', repository: { id: '42', name: 'api' } },
            signedForApi,
        );
        expect(getCommits).toHaveBeenLastCalledWith(
            expect.objectContaining({ repository: { id: '42', name: 'api' } }),
        );

        for (const repository of [undefined, { id: '', name: '' }]) {
            await call(
                tools.listCommits(),
                { teamId: 'team-1', ...(repository && { repository }) },
                wholeOrganization,
            );
            expect(getCommits).toHaveBeenLastCalledWith(
                expect.objectContaining({ repository: undefined }),
            );
        }
    });
});
