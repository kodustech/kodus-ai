jest.mock('@libs/ee/configs/environment', () => ({
    environment: { API_CLOUD_MODE: false },
}));

import { BusinessValidationService } from '../business-validation.service';
import { extractTaskReferences } from '../task-references';
import { GitIssuesTracker } from './git-issues.tracker';
import type { McpToolSession } from './mcp-tool-session';
import type { TrackerReadContext } from './tracker';

/** Issues of a repository other than the PR's own. All content is synthetic. */

type Call = [string, Record<string, unknown>];

function session(): McpToolSession & { calls: Call[] } {
    const calls: Call[] = [];
    return {
        calls,
        called: [] as string[],
        tools: async () => [],
        call: async (name: string, args: Record<string, unknown>) => {
            calls.push([name, args]);
            return {
                success: true,
                data: {
                    number: args.issueNumber,
                    title: 'Add a retry',
                    body: 'Retries three times.',
                    url: 'https://git.example.test/issue',
                },
            };
        },
        close: async () => undefined,
    } as any;
}

const context = (
    extra: Partial<TrackerReadContext> = {},
): TrackerReadContext => ({
    organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
    repository: { owner: 'acme', name: 'web' },
    ...extra,
});

const referenceIn = (body: string) => extractTaskReferences({ body })[0];

describe('Git Issues: a reference to an issue of another repository', () => {
    it('is read when the workspace selected that repository, named as it is stored', async () => {
        const tools = session();

        const read = await new GitIssuesTracker(tools).read(
            referenceIn('Closes ACME/API#12'),
            context({
                referableRepositories: [
                    { owner: 'acme', name: 'web' },
                    { owner: 'Acme', name: 'api' },
                ],
            }),
        );

        expect(read.status).toBe('found');
        expect(tools.calls).toEqual([
            [
                'KODUS_GET_ISSUE',
                expect.objectContaining({
                    repository: { owner: 'Acme', name: 'api' },
                    issueNumber: 12,
                }),
            ],
        ]);
        expect(read.status === 'found' && read.task.id).toBe('Acme/api#12');
    });

    it.each([
        ['a repository the workspace did not select', 'Closes acme/billing#12'],
        ['a repository of another owner', 'Closes other/api#12'],
    ])(
        'is not read for %s, and answers like a task that does not exist',
        async (_name, body) => {
            const tools = session();

            const read = await new GitIssuesTracker(tools).read(
                referenceIn(body),
                context({
                    referableRepositories: [
                        { owner: 'acme', name: 'web' },
                        { owner: 'acme', name: 'api' },
                    ],
                }),
            );

            expect(read.status).toBe('not_found');
            expect(tools.calls).toEqual([]);
        },
    );

    it('is not read when nothing says which repositories the workspace selected', async () => {
        const tools = session();

        const read = await new GitIssuesTracker(tools).read(
            referenceIn('Closes acme/api#12'),
            context(),
        );

        expect(read.status).toBe('not_found');
        expect(tools.calls).toEqual([]);
    });

    it("still reads the PR's own repository named in full, and a bare number", async () => {
        const tools = session();
        const tracker = new GitIssuesTracker(tools);

        const full = await tracker.read(
            referenceIn('Closes Acme/Web#12'),
            context(),
        );
        const bare = await tracker.read(referenceIn('Closes #13'), context());

        expect(full.status === 'found' && full.task.id).toBe('#12');
        expect(bare.status === 'found' && bare.task.id).toBe('#13');
        expect(tools.calls.map(([, args]) => args.repository)).toEqual([
            { owner: 'acme', name: 'web' },
            { owner: 'acme', name: 'web' },
        ]);
    });
});

describe('Business Logic: the repositories another repository may be named among', () => {
    const selection = [
        {
            integration: { uuid: 'conn-github' },
            configValue: [
                { id: '1', name: 'web', full_name: 'acme/web' },
                { id: '2', name: 'api', full_name: 'acme/api' },
            ],
        },
        {
            integration: { uuid: 'conn-gitlab' },
            configValue: [{ id: '7', name: 'group/tools' }],
        },
    ];
    const build = (rows: unknown = selection) => {
        const findAllOfTeamByConfigKey = jest.fn(async () => rows);
        const service = new BusinessValidationService(
            {} as any,
            {} as any,
            { findByKey: async () => undefined } as any,
            {} as any,
            undefined,
            undefined,
            undefined,
            undefined,
            { findAllOfTeamByConfigKey } as any,
        );
        const referable = (
            body: string,
            own?: Record<string, unknown>,
        ): Promise<Array<{ owner: string; name: string }>> =>
            (service as any).referableRepositories(
                extractTaskReferences({ body }),
                { organizationId: 'org-1', teamId: 'team-1' },
                own,
            );
        return { referable, findAllOfTeamByConfigKey };
    };

    it("are those selected on the connection of the PR's repository", async () => {
        const { referable } = build();

        expect(
            await referable('Closes acme/api#12', { id: '1', name: 'web' }),
        ).toEqual([
            { owner: 'acme', name: 'web' },
            { owner: 'acme', name: 'api' },
        ]);
        expect(
            await referable('Closes acme/api#12', {
                id: '7',
                name: 'group/tools',
            }),
        ).toEqual([{ owner: 'group', name: 'tools' }]);
    });

    it("are none when the workspace did not select the PR's repository", async () => {
        const { referable } = build();

        expect(
            await referable('Closes acme/api#12', { id: '404', name: 'web' }),
        ).toEqual([]);
    });

    it('are found by the name of the repository when it has no id, and are every selected one when no repository is given', async () => {
        const { referable } = build();

        expect(
            await referable('acme/api#12', { owner: 'acme', name: 'web' }),
        ).toEqual([
            { owner: 'acme', name: 'web' },
            { owner: 'acme', name: 'api' },
        ]);
        expect(await referable('acme/api#12')).toEqual([
            { owner: 'acme', name: 'web' },
            { owner: 'acme', name: 'api' },
            { owner: 'group', name: 'tools' },
        ]);
    });

    it('are not read when no reference names a repository', async () => {
        const { referable, findAllOfTeamByConfigKey } = build();

        expect(await referable('Closes #12', { id: '1', name: 'web' })).toEqual(
            [],
        );
        expect(findAllOfTeamByConfigKey).not.toHaveBeenCalled();
    });

    it('are none when the selection cannot be read', async () => {
        const { referable, findAllOfTeamByConfigKey } = build();
        findAllOfTeamByConfigKey.mockRejectedValue(new Error('unavailable'));

        expect(
            await referable('Closes acme/api#12', { id: '1', name: 'web' }),
        ).toEqual([]);
    });
});
