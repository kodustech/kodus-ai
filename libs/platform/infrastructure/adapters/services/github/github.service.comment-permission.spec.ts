import { ConfigService } from '@nestjs/config';

import { CommentPermissionRefusedError } from '@libs/core/infrastructure/pipeline/interfaces/checks-adapter.interface';

import { GithubService } from './github.service';

jest.mock('@libs/mcp-server/services/mcp-manager.service', () => ({
    MCPManagerService: jest.fn(),
}));

// Dev stack 2026-12-17: a personal access token without write access made every Runtime comment fail, retried as if it could pass.
describe('GithubService.createIssueComment: a token that may not write comments', () => {
    const httpError = (status: number, message: string, headers: Record<string, string> = {}) => Object.assign(new Error(message), { status, response: { headers } });
    const makeService = (error: Error) => {
        const service = new GithubService({} as any, {} as any, {} as any, {} as any, { get: jest.fn() } as unknown as ConfigService);
        jest.spyOn(service as any, 'getGithubAuthDetails').mockResolvedValue({ org: 'acme', authMode: 'token' });
        jest.spyOn(service as any, 'instanceOctokit').mockResolvedValue({ issues: { createComment: jest.fn().mockRejectedValue(error) } });
        return service;
    };
    const post = (service: GithubService, refusal?: 'throw') =>
        service.createIssueComment({ organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' }, repository: { id: '1', name: 'app' }, prNumber: 3, body: 'b', ...(refusal ? { refusal } : {}) });
    const refused = () => httpError(403, 'Resource not accessible by personal access token');

    it('throws CommentPermissionRefusedError to a caller that asked for it', async () => {
        await expect(post(makeService(refused()), 'throw')).rejects.toBeInstanceOf(CommentPermissionRefusedError);
    });

    it('answers null as before to every other caller', async () => {
        await expect(post(makeService(refused()))).resolves.toBeNull();
    });

    it('never reads a rate limit, a locked conversation or a 5xx as a refused permission', async () => {
        for (const e of [
            httpError(403, 'Resource not accessible by personal access token', { 'x-ratelimit-remaining': '0' }),
            httpError(403, 'Unable to create comment because issue is locked.'),
            httpError(502, 'Bad Gateway'),
        ])
            await expect(post(makeService(e), 'throw')).resolves.toBeNull();
    });
});
