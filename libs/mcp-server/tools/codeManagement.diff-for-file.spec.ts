import { z } from 'zod';

import { GithubService } from '@libs/platform/infrastructure/adapters/services/github/github.service';
import githubRenameAndModeOnly from '@libs/platform/infrastructure/adapters/services/github/__fixtures__/pr-files-rename-and-mode-only.json';

import { CodeManagementTools } from './codeManagement.tools';

/**
 * KODUS_GET_DIFF_FOR_FILE declares `data: string`. Asking for a file the PR
 * does not change (or one with no textual patch) returned `data: undefined`,
 * which the MCP server rejects as an output validation error (prod, -32602),
 * so the agent got a protocol error instead of an answer.
 */
describe('KODUS_GET_DIFF_FOR_FILE', () => {
    const args = {
        organizationId: 'org',
        teamId: 'team',
        repository: { id: 'repo', name: 'repo' },
        prNumber: 7,
        filePath: 'src/not-in-this-pr.ts',
    };

    const toolFor = (files: Array<{ filename: string; patch?: string }>) =>
        new CodeManagementTools({
            getFilesByPullRequestId: jest.fn(async () => files),
        } as any).getDiffForFile();

    it('answers within its own schema for a file the PR does not change', async () => {
        const tool = toolFor([
            { filename: 'src/changed.ts', patch: '@@ -1 +1 @@' },
        ]);

        const response: any = await tool.execute(args as any);

        expect(() =>
            (tool.outputSchema as z.ZodTypeAny).parse(
                response.structuredContent,
            ),
        ).not.toThrow();
        expect(response.structuredContent.success).toBe(false);
    });

    it('answers within its own schema for a changed file that has no textual patch', async () => {
        const tool = toolFor([{ filename: args.filePath }]);

        const response: any = await tool.execute(args as any);

        expect(() =>
            (tool.outputSchema as z.ZodTypeAny).parse(
                response.structuredContent,
            ),
        ).not.toThrow();
    });

    // GitHub leaves the patch out and GitLab sends it empty; since #2671 the
    // GitHub adapter sends an empty one too for a file with no changed line.
    it.each([
        ['no patch', undefined],
        ['an empty patch', ''],
    ])('says a file with %s has no textual diff', async (_, patch) => {
        const tool = toolFor([{ filename: args.filePath, patch }]);

        const response: any = await tool.execute(args as any);

        expect(response.structuredContent).toEqual({
            success: true,
            data: `${args.filePath} changed without a textual diff (binary, renamed only, or too large to show)`,
        });
    });

    // The files GitHub returned for the #2671 QA PR (a pure rename and a
    // mode-only change), mapped by the real adapter.
    it.each(githubRenameAndModeOnly.map((f) => f.filename))(
        'says %s from a GitHub PR has no textual diff',
        async (filePath) => {
            const github = new GithubService(
                {} as any,
                {} as any,
                {} as any,
                { getFromCache: jest.fn(), addToCache: jest.fn() } as any,
                { get: () => undefined } as any,
            );
            jest.spyOn(github as any, 'getGithubAuthDetails').mockResolvedValue(
                { org: 'acme' },
            );
            jest.spyOn(github as any, 'instanceOctokit').mockResolvedValue({
                rest: { pulls: { listFiles: jest.fn() } },
                paginate: jest.fn().mockResolvedValue(githubRenameAndModeOnly),
            });
            const tool = new CodeManagementTools({
                getFilesByPullRequestId: (params: any) =>
                    github.getFilesByPullRequestId(params),
            } as any).getDiffForFile();

            const response: any = await tool.execute({
                ...args,
                filePath,
            } as any);

            expect(response.structuredContent).toEqual({
                success: true,
                data: `${filePath} changed without a textual diff (binary, renamed only, or too large to show)`,
            });
        },
    );

    it('returns the patch of a changed file', async () => {
        const tool = toolFor([
            { filename: args.filePath, patch: '@@ -1 +1 @@\n-a\n+b' },
        ]);

        const response: any = await tool.execute(args as any);

        expect(response.structuredContent).toEqual({
            success: true,
            data: '@@ -1 +1 @@\n-a\n+b',
        });
    });
});
