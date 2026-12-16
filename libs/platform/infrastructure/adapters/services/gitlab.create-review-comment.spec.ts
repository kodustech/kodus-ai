import { GitlabService } from './gitlab.service';

describe('GitlabService — createReviewComment anchor', () => {
    const makeService = (create: jest.Mock, latestHead = 'head') => {
        const service = Object.create(GitlabService.prototype) as GitlabService;

        Object.defineProperty(service, 'logger', {
            value: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
        });

        const internals = service as unknown as {
            getAuthDetails: () => Promise<unknown>;
            instanceGitlabApi: () => unknown;
            formatBodyForGitLab: () => string;
        };
        jest.spyOn(internals, 'getAuthDetails').mockResolvedValue({});
        jest.spyOn(internals, 'formatBodyForGitLab').mockReturnValue('body');
        jest.spyOn(internals, 'instanceGitlabApi').mockReturnValue({
            MergeRequests: {
                allDiffVersions: jest.fn().mockResolvedValue([
                    {
                        base_commit_sha: 'base',
                        start_commit_sha: 'start',
                        head_commit_sha: latestHead,
                    },
                ]),
            },
            MergeRequestDiscussions: { create },
        });

        return service;
    };

    const post = async (
        lineComment: Record<string, unknown>,
        latestHead = 'head',
    ) => {
        const create = jest
            .fn()
            .mockResolvedValue({ id: 'd1', notes: [{ id: 1 }] });
        await makeService(create, latestHead).createReviewComment({
            organizationAndTeamData: { organizationId: 'o', teamId: 't' },
            repository: { id: 7 },
            prNumber: 63,
            lineComment,
            commit: { sha: 'head' },
            language: 'en-US',
        });

        return create.mock.calls[0][3].position;
    };

    it('anchors a ranged comment on the last line of the range, not the first', async () => {
        const position = await post({
            path: 'src/report.ts',
            start_line: 26,
            line: 27,
        });

        expect(position.newLine).toBe(27);
    });

    it('does not send an endLine, which GitLab does not read', async () => {
        const position = await post({
            path: 'src/report.ts',
            start_line: 16,
            line: 17,
        });

        expect(position).not.toHaveProperty('endLine');
    });

    it('keeps a single-line comment on its line', async () => {
        const position = await post({ path: 'src/report.ts', line: 25 });

        expect(position.newLine).toBe(25);
    });

    describe('range highlight', () => {
        const gitlabRange = {
            start: { line: 26, oldLine: 20, added: true },
            end: { line: 30, oldLine: 22, added: true },
        };

        it('sends the whole range so the defect inside it is highlighted', async () => {
            const position = await post({
                path: 'src/report.ts',
                start_line: 26,
                line: 30,
                gitlabRange,
            });

            expect(position.newLine).toBe(30);
            expect(position.lineRange).toEqual({
                start: {
                    lineCode: '1a0751732708db992f4e2a8edf327d25008aae0d_20_26',
                    newLine: 26,
                    type: 'new',
                },
                end: {
                    lineCode: '1a0751732708db992f4e2a8edf327d25008aae0d_22_30',
                    newLine: 30,
                    type: 'new',
                },
            });
        });

        it('drops the range when a retry collapsed it to one line', async () => {
            const position = await post({
                path: 'src/report.ts',
                start_line: 30,
                line: 30,
                gitlabRange,
            });

            expect(position.lineRange).toBeUndefined();
        });

        it('drops the range when a push moved the merge request past the reviewed commit', async () => {
            const position = await post(
                {
                    path: 'src/report.ts',
                    start_line: 26,
                    line: 30,
                    gitlabRange,
                },
                'newer-head',
            );

            expect(position.newLine).toBe(30);
            expect(position.headSha).toBe('head');
            expect(position.lineRange).toBeUndefined();
        });

        it('sends no range for a comment that never had one', async () => {
            const position = await post({ path: 'src/report.ts', line: 30 });

            expect(position.lineRange).toBeUndefined();
        });
    });
});
