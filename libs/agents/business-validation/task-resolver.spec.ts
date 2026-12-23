import type { TaskReference, TrackerLookup } from './business-validation.types';
import { extractTaskReferences } from './task-references';
import {
    FIND_BUDGET_MS,
    repositoryForLookup,
    resolveTasks,
} from './task-resolver';
import { sameResult } from './runs/run-mapping';
import { GitIssuesTracker } from './trackers/git-issues.tracker';
import {
    TrackerConnectionError,
    type McpToolSession,
} from './trackers/mcp-tool-session';
import type { TaskTracker } from './trackers/tracker';

const warnings: Array<{ message: string; metadata?: Record<string, unknown> }> =
    [];
jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        warn: (entry: {
            message: string;
            metadata?: Record<string, unknown>;
        }) => warnings.push(entry),
        log: () => undefined,
        error: () => undefined,
        debug: () => undefined,
    }),
}));

const context = { organizationAndTeamData: { organizationId: 'org-1' } };

function tracker(
    name: string,
    tasks: Record<string, string>,
    options: {
        down?: boolean;
        teams?: string[];
        reads?: TaskReference['kind'][];
    } = {},
): TaskTracker & { reads: string[] } {
    const reads: string[] = [];
    return {
        name,
        reads,
        canRead: (r) => (options.reads ?? ['key']).includes(r.kind),
        read: async (r): Promise<TrackerLookup> => {
            reads.push(r.id);
            if (options.down) {
                return { status: 'error', message: '503' };
            }
            return tasks[r.id]
                ? {
                      status: 'found',
                      task: {
                          tracker: name,
                          id: r.id,
                          title: tasks[r.id],
                          description: tasks[r.id],
                      },
                  }
                : { status: 'not_found' };
        },
        ownsReference: async (r) =>
            (options.teams ?? []).includes(r.id.split('-')[0]),
        close: async () => undefined,
    };
}

const refs = (body: string, title?: string) =>
    extractTaskReferences({ title, body });

describe('resolveTasks', () => {
    it('returns every stated task a tracker confirms (UC-16)', async () => {
        const linear = tracker('Linear', { 'PLAT-1': 'a', 'PLAT-2': 'b' });
        const result = await resolveTasks(
            refs('Closes PLAT-1 and closes PLAT-2'),
            [linear],
            context,
        );
        expect(result.kind).toBe('found');
        expect(
            result.kind === 'found' && result.tasks.map((t) => t.task.id),
        ).toEqual(['PLAT-1', 'PLAT-2']);
    });

    it('skips a release that states more than three tasks, without asking the tracker (UC-17)', async () => {
        const linear = tracker('Linear', {});
        const result = await resolveTasks(
            refs('Closes A-1\nCloses A-2\nCloses A-3\nCloses A-4'),
            [linear],
            context,
        );
        expect(result.kind).toBe('too_many_references');
        expect(linear.reads).toEqual([]);
    });

    it('stays quiet on a version-looking key whose prefix no team owns (UC-14)', async () => {
        const result = await resolveTasks(
            refs('', 'fix: handle UTF-8 in the parser'),
            [tracker('Linear', {}, { teams: ['SAA'] })],
            context,
        );
        expect(result).toMatchObject({
            kind: 'not_found',
            looksIntended: false,
        });
    });

    it('reads a lowercase key in the title when a tracker has that team', async () => {
        const linear = tracker('Linear', { 'KOD-10': 'x' }, { teams: ['KOD'] });
        const result = await resolveTasks(
            refs('', 'feat(kod-10): sticky notes'),
            [linear],
            context,
        );
        expect(result.kind).toBe('found');
        expect(linear.reads).toEqual(['KOD-10']);
    });

    it('reads a key the branch states, even when the title wrote it in lower case first', async () => {
        const plugin = {
            ...tracker('Acme', { 'KOD-10': 'Sticky notes' }),
            ownsReference: async () => undefined,
        };
        const result = await resolveTasks(
            extractTaskReferences({
                title: 'feat(kod-10): sticky notes',
                branch: 'nina/kod-10-sticky-notes',
            }),
            [plugin],
            context,
        );
        expect(result.kind).toBe('found');
        expect(plugin.reads).toEqual(['KOD-10']);
    });

    it('never sends a lowercase version to a tracker, nor counts it toward a release (UC-14, UC-17)', async () => {
        const linear = tracker('Linear', { 'KOD-10': 'x' }, { teams: ['KOD'] });
        const noTask = await resolveTasks(
            refs('', 'feat: migrate to node-22 and es-2022 with gpt-5'),
            [linear],
            context,
        );
        expect(noTask.kind).toBe('no_reference');
        const withTask = await resolveTasks(
            refs(
                'Bumps node-22, es-2022, python-3 and gpt-5.',
                'feat(KOD-10): x',
            ),
            [linear],
            context,
        );
        expect(withTask.kind).toBe('found');
        expect(linear.reads).toEqual(['KOD-10']);
    });

    it('flags a typo of a real team key and names real tasks one typo away (UC-21)', async () => {
        const linear = tracker('Linear', { 'SAA-99': 'x' }, { teams: ['SAA'] });
        const result = await resolveTasks(
            refs('', 'feat(SAA-999): bulk archive'),
            [linear],
            context,
        );
        expect(result).toMatchObject({
            kind: 'not_found',
            looksIntended: true,
            intended: { tracker: 'Linear', nearby: ['SAA-99'] },
        });
    });

    it('says the tracker is unavailable rather than that the task is missing (UC-22)', async () => {
        const result = await resolveTasks(
            refs('', 'feat(PLAT-1): x'),
            [tracker('Linear', {}, { down: true })],
            context,
        );
        expect(result.kind).toBe('tracker_unavailable');
    });

    it('does not call a task a typo when the tracker answered something it could not read', async () => {
        // A server that returns its error as plain text content (no isError)
        // reads as "answered, without the issue": that is no proof the task
        // is missing, so the author must not be told DEV-5400 is a typo.
        const jira = {
            ...tracker('Jira', {}, { teams: ['DEV'] }),
            read: async (): Promise<TrackerLookup> => ({
                status: 'not_found',
                unread: true,
            }),
        };
        const result = await resolveTasks(
            refs('', 'feat(DEV-5400): export invoices'),
            [jira],
            context,
        );
        expect(result.kind).toBe('tracker_unavailable');
        expect(result.attempts[0]).toMatchObject({
            tracker: 'Jira',
            status: 'error',
        });
    });

    it('keeps an unreadable answer from a tracker that does not own the key a miss, not an outage', async () => {
        // A custom plugin that says "no such task" in plain text, for a key of
        // a project it doesn't have: the PR is told the task wasn't found, and
        // no admin is told the plugin is down.
        const plugin = {
            ...tracker('Plugin', {}, { teams: [] }),
            read: async (): Promise<TrackerLookup> => ({
                status: 'not_found',
                unread: true,
            }),
        };
        const result = await resolveTasks(
            refs('', 'feat(DEV-5400): export invoices'),
            [plugin],
            context,
        );
        expect(result).toMatchObject({
            kind: 'not_found',
            looksIntended: false,
        });
    });

    it('still calls it a typo when the tracker read cleanly that the task does not exist', async () => {
        const jira = tracker('Jira', {}, { teams: ['DEV'] });
        const result = await resolveTasks(
            refs('', 'feat(DEV-5400): export invoices'),
            [jira],
            context,
        );
        expect(result).toMatchObject({
            kind: 'not_found',
            looksIntended: true,
        });
    });

    it('treats a plugin with no read tool as unreadable, not as an outage to retry', async () => {
        const plugin: TaskTracker = {
            name: 'Acme',
            canRead: () => true,
            read: async () => ({
                status: 'error',
                message: 'Acme has no tool that reads one task by its id',
                setup: true,
            }),
            close: async () => undefined,
        };
        const result = await resolveTasks(
            refs('Closes AB#12'),
            [plugin],
            context,
        );
        expect(result.kind).toBe('no_capable_tracker');
        expect(result.attempts).toEqual([
            expect.objectContaining({ tracker: 'Acme', setup: true }),
        ]);
    });

    it('says no connected tracker reads a git issue when only Linear is connected (UC-11)', async () => {
        const result = await resolveTasks(
            refs('Closes #183'),
            [tracker('Linear', {})],
            context,
        );
        expect(result.kind).toBe('no_capable_tracker');
    });

    it('keeps a lowercase key when listing the teams failed, so the outage shows', async () => {
        const linear = {
            ...tracker('Linear', {}, { down: true }),
            ownsReference: async () => {
                throw new Error('list_teams timed out');
            },
        };
        const result = await resolveTasks(
            refs('', 'feat(kod-10): sticky notes'),
            [linear],
            context,
        );
        expect(result.kind).toBe('tracker_unavailable');
    });

    it('asks a tracker whose connection failed once per run, however many keys the PR has', async () => {
        let asked = 0;
        warnings.length = 0;
        const linear = {
            ...tracker('Linear', {}, { down: true }),
            ownsReference: async () => {
                asked += 1;
                throw new TrackerConnectionError(
                    'Failed to connect to any MCP server',
                );
            },
        };
        const result = await resolveTasks(
            refs(
                'Compares opus-5 with fable-5 over round-1 and round-2',
                'feat(kod-10): sticky notes',
            ),
            [linear],
            context,
        );
        expect(asked).toBe(1);
        expect(result.kind).toBe('tracker_unavailable');
        const kept = warnings.filter((w) =>
            w.message.includes('could not list its keys'),
        );
        expect(kept).toHaveLength(1);
        expect(kept[0].metadata).toMatchObject({
            tracker: 'Linear',
            keptKeys: 5,
        });
    });

    it('still drops version strings and reads the real task when one team lookup fails', async () => {
        const linear = {
            ...tracker('Linear', { 'KOD-10': 'Sticky notes' }),
            ownsReference: async (r: { id: string }) => {
                const prefix = r.id.split('-')[0];
                if (prefix === 'GPT') {
                    throw new Error('503 Service Unavailable');
                }
                return prefix === 'KOD';
            },
        };
        const result = await resolveTasks(
            refs(
                '',
                'compare gpt-5, node-22, python-3 and openssl-3 for kod-10',
            ),
            [linear],
            context,
        );
        expect(result.kind).toBe('found');
        expect(linear.reads).toContain('KOD-10');
        expect(linear.reads).not.toContain('NODE-22');
    });

    it('still reports the miss when the typo check cannot list the keys', async () => {
        const linear = {
            ...tracker('Linear', {}),
            ownsReference: async () => {
                throw new Error('list_teams timed out');
            },
        };
        const result = await resolveTasks(
            refs('', 'feat(SAA-999): bulk archive'),
            [linear],
            context,
        );
        expect(result).toMatchObject({
            kind: 'not_found',
            looksIntended: false,
        });
    });

    it('stops the agents once their shared budget is spent', async () => {
        let now = 1_000;
        const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
        const finds: string[] = [];
        const linear: TaskTracker = {
            ...tracker('Linear', {}),
            find: async (r) => {
                finds.push(r.id);
                now += FIND_BUDGET_MS;
                return undefined;
            },
        };
        try {
            await resolveTasks(
                refs('', 'feat: PLAT-1 and PLAT-2'),
                [linear],
                context,
            );
        } finally {
            clock.mockRestore();
        }
        expect(finds).toEqual(['PLAT-1']);
    });

    it('never reads a #N the description only mentions as the task', async () => {
        const issues = tracker(
            'Git Issues',
            { '45': 'another feature' },
            { reads: ['git_issue'] },
        );
        const result = await resolveTasks(
            refs('Similar to #45, see the screenshot.', 'feat: reorder'),
            [issues],
            context,
        );
        expect(result.kind).toBe('no_reference');
        expect(issues.reads).toEqual([]);
    });
});

describe('an issue number after a branch prefix', () => {
    const issues = (titles: Record<string, string>) =>
        tracker('Git Issues', titles, { reads: ['git_issue'] });

    it('counts the issue when its title shares a word with the branch', async () => {
        const result = await resolveTasks(
            extractTaskReferences({ branch: 'feature/12-add-login' }),
            [issues({ '12': 'Login page for guests' })],
            context,
        );
        expect(result.kind).toBe('found');
    });

    it('does not judge an unrelated issue a status code happens to number', async () => {
        const result = await resolveTasks(
            extractTaskReferences({ branch: 'fix/404-on-login' }),
            [issues({ '404': 'Dark mode toggle' })],
            context,
        );
        expect(result.kind).toBe('not_found');
    });

    it('matches accents and plurals, not three-letter words like "add"', async () => {
        const read = (branch: string, title: string) =>
            resolveTasks(
                extractTaskReferences({ branch }),
                [issues({ '7': title })],
                context,
            ).then((r) => r.kind);
        await expect(
            read('feat/7-relatorio-mensal', 'Relatórios mensais'),
        ).resolves.toBe('found');
        await expect(read('fix/7-add-cache', 'Add dark mode')).resolves.toBe(
            'not_found',
        );
    });
});

describe('repositoryForLookup', () => {
    it('splits a name given as owner/name, so #12 is read in the right repository', () => {
        expect(
            repositoryForLookup({
                name: 'acme/notes',
                owner: 'acme',
            }),
        ).toEqual({ owner: 'acme', name: 'notes' });
        expect(repositoryForLookup({ name: 'acme/notes' })).toEqual({
            owner: 'acme',
            name: 'notes',
        });
    });

    it('takes the owner from the full name, nested groups included', () => {
        expect(
            repositoryForLookup({
                name: 'notes',
                fullName: 'acme/platform/notes',
            }),
        ).toEqual({ owner: 'acme/platform', name: 'notes' });
    });

    it('reads the namespace from the path, not a display-name owner (GitLab)', () => {
        expect(
            repositoryForLookup({
                name: 'acme.dev/notes',
                owner: 'Acme Corp',
            }),
        ).toEqual({ owner: 'acme.dev', name: 'notes' });
    });
});

// The QA check of #1941: a dispute re-check reads the task back by its URL,
// and the same verdict must still be the same result.
describe('an issue of the PR repository, named by number or by URL', () => {
    const repository = { owner: 'acme', name: 'web' };
    const issueUrl = 'https://github.com/acme/web/issues/31';
    const gitIssues = () =>
        new GitIssuesTracker({
            called: [],
            call: async () => ({
                success: true,
                data: {
                    number: 31,
                    title: 'Export',
                    body: '- AC1',
                    url: issueUrl,
                },
            }),
        } as unknown as McpToolSession);
    const runOf = async (text: string) => {
        const resolution = await resolveTasks(
            extractTaskReferences({ command: text }),
            [gitIssues()],
            { ...context, repository },
        );
        if (resolution.kind !== 'found') {
            throw new Error(`${text}: ${resolution.kind}`);
        }
        return {
            outcome: 'validated' as const,
            passed: false,
            unseenFiles: [],
            references: [],
            attempts: resolution.attempts,
            tasks: resolution.tasks.map(({ task }) => ({
                tracker: task.tracker,
                id: task.id,
                passed: false,
                requirements: [{ requirement: 'AC1', state: 'missing' }],
                outOfScope: [],
            })),
        } as any;
    };

    it('is looked up and stored as #31 either way', async () => {
        for (const text of ['#31', issueUrl]) {
            const run = await runOf(text);
            expect(run.attempts.map((a: any) => a.reference)).toEqual(['#31']);
            expect(run.tasks.map((t: any) => t.id)).toEqual(['#31']);
        }
    });

    it('is the same result when the verdict is the same', async () => {
        expect(sameResult(await runOf('#31'), await runOf(issueUrl))).toBe(
            true,
        );
    });

    it('judges one issue named in the title and by URL in the body once, as closed', async () => {
        const resolution = await resolveTasks(
            extractTaskReferences({
                title: 'feat: export (#31)',
                body: `Closes ${issueUrl}`,
            }),
            [gitIssues()],
            { ...context, repository },
        );
        expect(resolution.kind).toBe('found');
        const tasks = resolution.kind === 'found' ? resolution.tasks : [];
        expect(tasks.map((t) => t.task.id)).toEqual(['#31']);
        expect(tasks[0].reference?.intent).toBe('closes');
    });

    it("keeps #31 and another repository's #31 as two tasks", async () => {
        const resolution = await resolveTasks(
            extractTaskReferences({ body: 'Closes #31, closes acme/specs#31' }),
            [gitIssues()],
            {
                ...context,
                repository,
                // The workspace selected both repositories.
                referableRepositories: [
                    repository,
                    { owner: 'acme', name: 'specs' },
                ],
            },
        );
        expect(
            resolution.kind === 'found' &&
                resolution.tasks.map((t) => t.task.id),
        ).toEqual(['#31', 'acme/specs#31']);
    });

    it("keeps another repository's issue apart from the PR's own", async () => {
        const resolution = await resolveTasks(
            extractTaskReferences({ command: 'acme/specs#31' }),
            [gitIssues()],
            { ...context, repository },
        );
        expect(resolution.attempts.map((a) => a.reference)).toEqual([
            'acme/specs#31',
        ]);
    });
});
