import { ConfigService } from '@nestjs/config';

import { GithubService } from './github.service';

jest.mock('@libs/mcp-server/services/mcp-manager.service', () => ({
    MCPManagerService: jest.fn(),
}));

/**
 * #2420 QA: a finding that names a file but no line used to be a PR
 * conversation comment, which has no reply thread, so `@kody` could not be
 * asked about it. It is now a review comment on the whole file, and GitHub
 * refusing that keeps the conversation comment.
 */
describe('GithubService.createIssueComment — line-less finding on its file', () => {
    const organizationAndTeamData = {
        organizationId: 'org-1',
        teamId: 'team-1',
    };
    const repository = { id: '1', name: 'claude-ares' } as any;

    const makeService = (createReviewComment: jest.Mock) => {
        const octokit = {
            pulls: {
                get: jest
                    .fn()
                    .mockResolvedValue({ data: { head: { sha: 'head-sha' } } }),
                createReviewComment,
            },
            issues: {
                createComment: jest
                    .fn()
                    .mockResolvedValue({ data: { id: 7001 } }),
            },
        };
        const service = new GithubService(
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            { get: jest.fn() } as unknown as ConfigService,
        );
        jest.spyOn(service as any, 'getGithubAuthDetails').mockResolvedValue({
            org: 'sartorijr',
            authMode: 'token',
        });
        jest.spyOn(service as any, 'instanceOctokit').mockResolvedValue(
            octokit,
        );
        return { service, octokit };
    };

    const post = (service: GithubService, suggestion?: object) =>
        service.createIssueComment({
            organizationAndTeamData,
            repository,
            prNumber: 19,
            body: 'PR title missing the [qa2420] prefix',
            suggestion,
        });

    it('posts a file-level review comment on the file the finding names', async () => {
        const { service, octokit } = makeService(
            jest.fn().mockResolvedValue({
                data: { id: 555, subject_type: 'file' },
            }),
        );

        const created = await post(service, {
            id: 'sug-E',
            relevantFile: 'qa2420/MembershipBilling.cs',
        });

        expect(octokit.pulls.createReviewComment).toHaveBeenCalledWith({
            owner: 'sartorijr',
            repo: 'claude-ares',
            pull_number: 19,
            commit_id: 'head-sha',
            path: 'qa2420/MembershipBilling.cs',
            subject_type: 'file',
            body: 'PR title missing the [qa2420] prefix',
        });
        expect(octokit.issues.createComment).not.toHaveBeenCalled();
        // The id stored on the record is the review comment's, which a
        // reply in its thread carries as in_reply_to_id.
        expect(created).toEqual({ id: 555, subject_type: 'file' });
    });

    it('posts in the conversation when GitHub refuses the file comment', async () => {
        const refused = Object.assign(new Error('Validation Failed'), {
            status: 422,
        });
        const { service, octokit } = makeService(
            jest.fn().mockRejectedValue(refused),
        );

        const created = await post(service, {
            id: 'sug-E',
            relevantFile: 'qa2420/Removed.cs',
        });

        expect(octokit.issues.createComment).toHaveBeenCalledWith({
            owner: 'sartorijr',
            repo: 'claude-ares',
            issue_number: 19,
            body: 'PR title missing the [qa2420] prefix',
        });
        expect(created).toEqual({ id: 7001 });
    });

    it('posts in the conversation when the PR head cannot be read', async () => {
        const { service, octokit } = makeService(jest.fn());
        octokit.pulls.get.mockRejectedValue(
            Object.assign(new Error('Bad Gateway'), { status: 502 }),
        );

        const created = await post(service, {
            id: 'sug-E',
            relevantFile: 'qa2420/MembershipBilling.cs',
        });

        // Nothing was written, so the conversation comment cannot duplicate.
        expect(octokit.pulls.createReviewComment).not.toHaveBeenCalled();
        expect(created).toEqual({ id: 7001 });
    });

    it('does not post a second comment when the file comment write may have landed', async () => {
        const timedOut = Object.assign(new Error('Bad Gateway'), {
            status: 502,
        });
        const { service, octokit } = makeService(
            jest.fn().mockRejectedValue(timedOut),
        );

        const created = await post(service, {
            id: 'sug-E',
            relevantFile: 'qa2420/MembershipBilling.cs',
        });

        expect(octokit.pulls.createReviewComment).toHaveBeenCalledTimes(1);
        expect(octokit.issues.createComment).not.toHaveBeenCalled();
        expect(created).toBeNull();
    });

    it('keeps a finding that names no file in the conversation', async () => {
        const { service, octokit } = makeService(jest.fn());

        await post(service, { id: 'sug-T' });
        await post(service);

        expect(octokit.pulls.createReviewComment).not.toHaveBeenCalled();
        expect(octokit.issues.createComment).toHaveBeenCalledTimes(2);
    });
});
