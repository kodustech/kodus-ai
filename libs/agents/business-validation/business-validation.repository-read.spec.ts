jest.mock('@libs/ee/configs/environment', () => ({
    environment: { API_CLOUD_MODE: false },
}));

jest.mock('./task-resolver', () => {
    const actual = jest.requireActual('./task-resolver');
    return { ...actual, resolveTasks: jest.fn(actual.resolveTasks) };
});
jest.mock('./trackers/tracker-catalog', () => {
    const actual = jest.requireActual('./trackers/tracker-catalog');
    return { ...actual, buildTaskTrackers: jest.fn(actual.buildTaskTrackers) };
});

import { BusinessValidationService } from './business-validation.service';
import { resolveTasks } from './task-resolver';
import { buildTaskTrackers } from './trackers/tracker-catalog';
import { extractTaskReferences } from './task-references';
import { GitIssuesTracker } from './trackers/git-issues.tracker';
import type { McpToolSession } from './trackers/mcp-tool-session';

/** Which repository a bare issue number is read from. All content is synthetic. */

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
                data: { number: args.issueNumber, title: 'Add a retry' },
            };
        },
        close: async () => undefined,
    } as any;
}

const workspace = { organizationId: 'org-1', teamId: 'team-1' };

const selection = [
    {
        integration: { uuid: 'conn-github' },
        configValue: [
            { id: '1', name: 'web', full_name: 'acme/web' },
            { id: '2', name: 'api', organizationName: 'acme' },
            { id: '3', name: 'docs' },
        ],
    },
    {
        integration: { uuid: 'conn-gitlab' },
        configValue: [{ id: '7', name: 'group/tools' }],
    },
];

function build(rows: unknown = selection, wired = true) {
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
        wired ? ({ findAllOfTeamByConfigKey } as any) : undefined,
    );
    const toRead = (own?: Record<string, unknown>) =>
        (service as any).repositoryToRead(workspace, own) as Promise<{
            repository?: { owner?: string; name: string };
            repositoryOutsideSelection?: true;
        }>;
    return { toRead, findAllOfTeamByConfigKey };
}

describe('Business Logic: the repository a bare issue number is read from', () => {
    it.each([
        [
            'selected with that id and name',
            { id: '1', owner: 'acme', name: 'web' },
            { owner: 'acme', name: 'web' },
        ],
        [
            'selected under that name, whatever case, with no id given',
            { owner: 'ACME', name: 'Api' },
            { owner: 'ACME', name: 'Api' },
        ],
        [
            'selected with a path as its name',
            { id: '7', name: 'group/tools' },
            { owner: 'group', name: 'tools' },
        ],
        [
            'selected with that id and stored without its owner',
            { id: '3', owner: 'acme', name: 'docs' },
            { owner: 'acme', name: 'docs' },
        ],
    ])('is the one given when it is %s', async (_name, own, expected) => {
        const { toRead } = build();

        expect(await toRead(own)).toEqual({ repository: expected });
    });

    it('is the stored one when the id is selected and the request names another repository', async () => {
        const { toRead } = build();

        expect(
            await toRead({ id: '1', owner: 'other', name: 'private' }),
        ).toEqual({ repository: { owner: 'acme', name: 'web' } });
        expect(
            await toRead({ id: '3', owner: 'other', name: 'private' }),
        ).toEqual({ repository: { name: 'docs' } });
    });

    it.each([
        [
            'a name and an id the workspace did not select',
            { id: 'other/private', owner: 'other', name: 'private' },
        ],
        [
            'the name of a selected repository under another owner',
            { id: '404', owner: 'other', name: 'web' },
        ],
        ['an id alone that is not selected', { id: '404', name: 'web' }],
    ])('is none for %s', async (_name, own) => {
        const { toRead } = build();

        expect(await toRead(own)).toEqual({ repositoryOutsideSelection: true });
    });

    it('is none when the selection cannot be read', async () => {
        const { toRead, findAllOfTeamByConfigKey } = build();
        findAllOfTeamByConfigKey.mockRejectedValue(new Error('unavailable'));

        expect(await toRead({ id: '1', owner: 'acme', name: 'web' })).toEqual({
            repositoryOutsideSelection: true,
        });
    });

    it('says nothing when the run is about no repository, and reads no selection', async () => {
        const { toRead, findAllOfTeamByConfigKey } = build();

        expect(await toRead(undefined)).toEqual({});
        expect(findAllOfTeamByConfigKey).not.toHaveBeenCalled();
    });

    it('is the one given where no selection reader is wired', async () => {
        const { toRead } = build(selection, false);

        expect(await toRead({ owner: 'acme', name: 'web' })).toEqual({
            repository: { owner: 'acme', name: 'web' },
        });
    });
});

describe('Git Issues: a bare number in a run about a repository the workspace did not select', () => {
    const reference = extractTaskReferences({ body: 'Closes #12' })[0];

    it('reads no issue, with the repository the request named or any other', async () => {
        const { toRead } = build();
        const tools = session();

        const read = await new GitIssuesTracker(tools).read(reference, {
            organizationAndTeamData: workspace,
            ...(await toRead({
                id: 'other/private',
                owner: 'other',
                name: 'private',
            })),
        });

        expect(read.status).toBe('not_found');
        expect(tools.calls).toEqual([]);
    });

    it('does not hand the reference to the task finder', async () => {
        const tools = session();
        const finder = jest.fn();
        const tracker = new GitIssuesTracker(tools).useFinder(finder);
        const context = {
            organizationAndTeamData: workspace,
            repositoryOutsideSelection: true,
        };

        const direct = await tracker.read(reference, context);
        const found = await tracker.find(reference, context, direct as any);

        expect(found).toBeUndefined();
        expect(finder).not.toHaveBeenCalled();
        expect(tools.calls).toEqual([]);
    });

    it('still reads the issue of a selected repository', async () => {
        const { toRead } = build();
        const tools = session();

        const read = await new GitIssuesTracker(tools).read(reference, {
            organizationAndTeamData: workspace,
            ...(await toRead({ id: '1', owner: 'acme', name: 'web' })),
        });

        expect(read.status).toBe('found');
        expect(tools.calls).toEqual([
            [
                'KODUS_GET_ISSUE',
                expect.objectContaining({
                    repository: { owner: 'acme', name: 'web' },
                    issueNumber: 12,
                }),
            ],
        ]);
    });
});

describe('Business Logic: a run asked about a repository by what the request says of it', () => {
    const run = async (repository: Record<string, unknown>) => {
        const tools = session();
        (buildTaskTrackers as jest.Mock).mockReturnValueOnce([
            new GitIssuesTracker(tools),
        ]);
        (resolveTasks as jest.Mock).mockClear();
        const service = new BusinessValidationService(
            { getConnections: async () => [] } as any,
            {} as any,
            { findByKey: async () => undefined } as any,
            {} as any,
            undefined,
            undefined,
            undefined,
            undefined,
            { findAllOfTeamByConfigKey: async () => selection } as any,
        );
        // What the run does with the task once it is resolved is not under
        // test here; only what the trackers were asked.
        await (service as any)
            .run({
                door: 'cli',
                organizationAndTeamData: workspace,
                repository,
                taskInput: '#12',
                diff: 'diff --git a/a.ts b/a.ts',
            })
            .catch(() => undefined);
        expect(resolveTasks).toHaveBeenCalledTimes(1);
        return tools.calls;
    };

    it('reads no issue for a repository the workspace did not select', async () => {
        expect(
            await run({
                id: 'other/private',
                owner: 'other',
                name: 'private',
            }),
        ).toEqual([]);
    });

    it('reads the issue of a repository the workspace selected', async () => {
        expect(await run({ id: '1', owner: 'acme', name: 'web' })).toEqual([
            [
                'KODUS_GET_ISSUE',
                expect.objectContaining({
                    repository: { owner: 'acme', name: 'web' },
                    issueNumber: 12,
                }),
            ],
        ]);
    });
});
