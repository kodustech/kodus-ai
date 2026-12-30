import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { AzureReposPullRequestHandler } from './azureReposPullRequest.handler';
import { azureRuntimeCommentId, azureRuntimePullRequestEvent } from './azure-runtime-events';

const HEAD = 'a'.repeat(40);
const NEW_HEAD = 'b'.repeat(40);
const REPO = { id: '11111111-2222-3333-4444-555555555555', name: 'api', defaultBranch: 'refs/heads/main' };
const ORG = { organizationId: 'org-1', teamId: 'team-1' };

function build(withGate = true, stored: any = null) {
    const outbox = { create: jest.fn().mockResolvedValue(undefined) };
    const gate = { shouldRecord: jest.fn().mockResolvedValue(true) };
    const chat = { execute: jest.fn() };
    const enqueueReview = { execute: jest.fn().mockResolvedValue('job') };
    const codeManagement = {
        getCurrentUser: jest.fn().mockResolvedValue({ id: 'kody-identity' }),
        getDefaultBranch: jest.fn().mockResolvedValue('refs/heads/main'),
        getFilesByPullRequestId: jest.fn().mockResolvedValue([]),
    };
    const handler = new AzureReposPullRequestHandler(
        { execute: jest.fn() } as any,
        { getContext: jest.fn().mockResolvedValue({ organizationAndTeamData: ORG }) } as any,
        chat as any,
        { cacheExists: jest.fn().mockResolvedValue(false), addToCache: jest.fn() } as any,
        { execute: jest.fn() } as any,
        { emit: jest.fn() } as any,
        codeManagement as any,
        enqueueReview as any,
        { execute: jest.fn() } as any,
        { findByNumberAndRepositoryName: jest.fn().mockResolvedValue(stored) } as any,
        outbox as any,
        undefined,
        withGate ? (gate as any) : undefined,
    );
    const runtimeMessages = () =>
        outbox.create.mock.calls.map((c) => JSON.stringify(c[0])).filter((m) => !m.includes('sandbox'));
    return { handler, outbox, gate, chat, enqueueReview, codeManagement, runtimeMessages };
}

const prResource = (extra: Record<string, unknown> = {}) => ({
    pullRequestId: 7,
    status: 'active',
    isDraft: false,
    repository: REPO,
    lastMergeSourceCommit: { commitId: HEAD },
    createdBy: { id: 'author-id', uniqueName: 'dev@example.test', displayName: 'Dev' },
    labels: [{ name: 'runtime' }],
    ...extra,
});

const prParams = (event: string, resource: any) => ({
    platformType: PlatformType.AZURE_REPOS,
    event,
    payload: { id: `${event}-${Math.random()}`, eventType: event, resource },
    correlationId: 'corr-1',
});

const commentParams = (comment: Record<string, unknown>) => ({
    platformType: PlatformType.AZURE_REPOS,
    event: 'ms.vss-code.git-pullrequest-comment-event',
    payload: {
        eventType: 'ms.vss-code.git-pullrequest-comment-event',
        resource: {
            comment: {
                id: 1,
                parentCommentId: 0,
                content: '@kody runtime',
                commentType: 'text',
                author: { id: 'person-id', uniqueName: 'person@example.test', displayName: 'Person' },
                publishedDate: '2026-12-01T00:00:00Z',
                lastUpdatedDate: '2026-12-01T00:00:00Z',
                lastContentUpdatedDate: '2026-12-01T00:00:00Z',
                _links: { threads: { href: `https://dev.azure.com/acme/_apis/git/repositories/${REPO.id}/pullRequests/7/threads/42` } },
                ...comment,
            },
            pullRequest: prResource(),
        },
    },
    correlationId: 'corr-2',
});

describe('Azure Repos webhooks for the Kody Runtime', () => {
    describe('pull request events', () => {
        it('created is opened, with the head, draft, labels and author', async () => {
            const { handler, runtimeMessages } = build();
            await handler.execute(prParams('git.pullrequest.created', prResource()) as any);
            const [msg] = runtimeMessages();
            expect(msg).toContain('"event":"opened"');
            expect(msg).toContain(`"headSha":"${HEAD}"`);
            expect(msg).toContain('"draft":false');
            expect(msg).toContain('"labels":["runtime"]');
            expect(msg).toContain('"login":"dev@example.test"');
            expect(msg).toContain(`"id":"${REPO.id}"`);
            expect(msg).toContain('"prNumber":7');
        });

        it('updated with a head the stored PR never had is synchronize', async () => {
            const { handler, runtimeMessages } = build(true, { status: 'open', isDraft: false, commits: [{ sha: HEAD }] });
            await handler.execute(prParams('git.pullrequest.updated', prResource({ lastMergeSourceCommit: { commitId: NEW_HEAD } })) as any);
            expect(runtimeMessages()).toHaveLength(1);
            expect(runtimeMessages()[0]).toContain('"event":"synchronize"');
        });

        it('updated with no change the Runtime cares about writes nothing', async () => {
            const { handler, runtimeMessages } = build(true, { status: 'open', isDraft: false, commits: [{ sha: HEAD }] });
            await handler.execute(prParams('git.pullrequest.updated', prResource()) as any);
            expect(runtimeMessages()).toHaveLength(0);
        });

        it.each([
            ['completed', 'closed'],
            ['abandoned', 'closed'],
        ])('updated to %s is %s', async (status, event) => {
            const { handler, runtimeMessages } = build(true, { status: 'open', commits: [] });
            await handler.execute(prParams('git.pullrequest.updated', prResource({ status })) as any);
            expect(runtimeMessages()[0]).toContain(`"event":"${event}"`);
        });

        it('a stored closed PR active again is reopened; a stored draft published is ready_for_review', () => {
            expect(azureRuntimePullRequestEvent('git.pullrequest.updated', prResource(), { status: 'closed' })).toBe('reopened');
            expect(azureRuntimePullRequestEvent('git.pullrequest.updated', prResource(), { status: 'open', isDraft: true, commits: [{ sha: HEAD }] })).toBe(
                'ready_for_review',
            );
            expect(azureRuntimePullRequestEvent('git.pullrequest.merge.attempted', prResource(), null)).toBeNull();
        });

        it('writes nothing without the gate', async () => {
            const { handler, outbox } = build(false);
            await handler.execute(prParams('git.pullrequest.created', prResource()) as any);
            expect(outbox.create).not.toHaveBeenCalled();
        });
    });

    describe('@kody runtime comment', () => {
        it('is a comment event with the commenter and a per-PR comment id, and goes to neither chat nor review', async () => {
            const { handler, runtimeMessages, chat, enqueueReview } = build();
            await handler.execute(commentParams({}) as any);
            const [msg] = runtimeMessages();
            expect(msg).toContain('"event":"comment"');
            expect(msg).toContain('"commenter":{"id":"person-id","login":"person@example.test"}');
            expect(msg).toContain('"commentId":"42000001"');
            expect(chat.execute).not.toHaveBeenCalled();
            expect(enqueueReview.execute).not.toHaveBeenCalled();
        });

        it('ignores an edited comment and Kody\'s own comment, still keeping them out of chat', async () => {
            const edited = build();
            await edited.handler.execute(commentParams({ lastContentUpdatedDate: '2026-12-02T00:00:00Z' }) as any);
            expect(edited.runtimeMessages()).toHaveLength(0);
            expect(edited.chat.execute).not.toHaveBeenCalled();

            const kody = build();
            await kody.handler.execute(commentParams({ author: { id: 'kody-identity', uniqueName: 'kody@example.test' } }) as any);
            expect(kody.runtimeMessages()).toHaveLength(0);
            expect(kody.chat.execute).not.toHaveBeenCalled();
        });

        it('without the gate stays a chat mention', async () => {
            const { handler, outbox, chat } = build(false);
            await handler.execute(commentParams({}) as any);
            expect(outbox.create).not.toHaveBeenCalled();
            expect(chat.execute).toHaveBeenCalled();
        });

        it('comment ids repeat per thread, so the thread id leads', () => {
            const id = (thread: string, comment: number) =>
                azureRuntimeCommentId({ resource: { comment: { id: comment, _links: { threads: { href: `https://x.example.test/threads/${thread}` } } } } });
            expect(id('5', 1)).toBe('5000001');
            expect(id('6', 1)).not.toBe(id('5', 1));
            expect(id('5', 0)).toBeUndefined();
        });
    });

    describe('git.push', () => {
        const push = (ref: string, newObjectId = NEW_HEAD) => ({
            platformType: PlatformType.AZURE_REPOS,
            event: 'git.push',
            payload: { eventType: 'git.push', resource: { refUpdates: [{ name: ref, oldObjectId: HEAD, newObjectId }], repository: REPO } },
            correlationId: 'corr-3',
        });

        it('to the default branch records the push', async () => {
            const { handler, outbox } = build();
            expect(handler.canHandle(push('refs/heads/main') as any)).toBe(true);
            await handler.execute(push('refs/heads/main') as any);
            const msg = JSON.stringify(outbox.create.mock.calls[0][0]);
            expect(msg).toContain(`"headSha":"${NEW_HEAD}"`);
            expect(msg).toContain('"branch":"main"');
        });

        it('takes the 64-character ids of a SHA-256 repository, and its deletions', async () => {
            const sha256 = 'c'.repeat(64);
            const pr = build();
            await pr.handler.execute(prParams('git.pullrequest.created', prResource({ lastMergeSourceCommit: { commitId: sha256 } })) as any);
            expect(pr.runtimeMessages()[0]).toContain(`"headSha":"${sha256}"`);
            const { handler, outbox } = build();
            await handler.execute(push('refs/heads/main', sha256) as any);
            expect(JSON.stringify(outbox.create.mock.calls[0][0])).toContain(`"headSha":"${sha256}"`);
            expect(handler.canHandle(push('refs/heads/main', '0'.repeat(64)) as any)).toBe(false);
        });

        it('to another branch, a branch deletion, or without the gate is not handled', () => {
            expect(build().handler.canHandle(push('refs/heads/feature') as any)).toBe(false);
            expect(build().handler.canHandle(push('refs/heads/main', '0'.repeat(40)) as any)).toBe(false);
            expect(build(false).handler.canHandle(push('refs/heads/main') as any)).toBe(false);
        });
    });
});
