jest.mock(
    '@libs/issues/application/use-cases/generate-issues-from-pr-closed.use-case',
    () => ({ GenerateIssuesFromPrClosedUseCase: class GenerateIssuesFromPrClosedUseCase {} }),
);
jest.mock(
    '@libs/platform/application/use-cases/codeManagement/chatWithKodyFromGit.use-case',
    () => ({ ChatWithKodyFromGitUseCase: class ChatWithKodyFromGitUseCase {} }),
);

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { BitbucketPullRequestHandler } from './bitbucketPullRequest.handler';

const SHA = 'd'.repeat(40);
const ctx = { organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' } };

/** The observed facts inside the outbox envelope (wherever runtimeEnvelope puts them). */
const observed = (value: any): any => {
    if (!value || typeof value !== 'object') return undefined;
    if ('observedAt' in value) return value;
    for (const v of Object.values(value)) {
        const found = observed(v);
        if (found) return found;
    }
    return undefined;
};

const build = (withGate = true) => {
    const outbox = { create: jest.fn().mockResolvedValue(undefined) };
    const chat = { execute: jest.fn() };
    const enqueueReview = { execute: jest.fn().mockResolvedValue('job') };
    const codeManagement = { getDefaultBranch: jest.fn().mockResolvedValue('main'), getCommitsForPullRequestForCodeReview: jest.fn().mockResolvedValue([]) };
    const gate = { shouldRecord: jest.fn().mockResolvedValue(true) };
    const handler = new BitbucketPullRequestHandler(
        { getContext: jest.fn().mockResolvedValue(ctx) } as any,
        { findByNumberAndRepositoryName: jest.fn().mockResolvedValue(null) } as any,
        { execute: jest.fn().mockResolvedValue({ status: 'open' }) } as any,
        chat as any,
        codeManagement as any,
        { execute: jest.fn() } as any,
        { emit: jest.fn() } as any,
        enqueueReview as any,
        { execute: jest.fn().mockResolvedValue(undefined) } as any,
        outbox as any,
        undefined,
        withGate ? (gate as any) : undefined,
    );
    const written = () => outbox.create.mock.calls.map(([m]) => observed(m)).filter(Boolean);
    return { handler, outbox, chat, enqueueReview, codeManagement, written };
};

const cloudPr = (extra: Record<string, unknown> = {}) => ({
    isDataCenterEvent: false,
    actor: { type: 'user', uuid: '{u-1}', account_id: 'acc-1' },
    repository: { uuid: '{repo-1}', name: 'app', full_name: 'ws/app' },
    pullrequest: {
        id: 5,
        state: 'OPEN',
        draft: true,
        author: { type: 'user', account_id: 'acc-2' },
        source: { commit: { hash: SHA.slice(0, 12) }, repository: { full_name: 'ws/app' } },
        destination: { branch: { name: 'main' } },
    },
    ...extra,
});

const dcPr = (extra: Record<string, unknown> = {}) => ({
    isDataCenterEvent: true,
    actor: { name: 'dev' },
    pullrequest: {
        id: 9,
        state: 'OPEN',
        draft: false,
        author: { user: { name: 'dev', type: 'NORMAL' } },
        fromRef: { latestCommit: SHA },
        toRef: { displayId: 'main', repository: { id: 7, name: 'app', slug: 'app', project: { key: 'PRJ' } } },
    },
    ...extra,
});

const run = (handler: BitbucketPullRequestHandler, event: string, payload: unknown) =>
    handler.execute({ platformType: PlatformType.BITBUCKET, event, payload, correlationId: 'c-1' } as any);

describe('BitbucketPullRequestHandler for the Kody Runtime', () => {
    it.each([
        ['pullrequest:created', 'opened'],
        ['pullrequest:updated', 'synchronize'],
        ['pullrequest:fulfilled', 'closed'],
        ['pullrequest:rejected', 'closed'],
    ])('Cloud %s is %s, without the abbreviated head', async (event, expected) => {
        const t = build();
        await run(t.handler, event, cloudPr());
        const [p] = t.written();
        expect(p).toMatchObject({ event: expected, prNumber: 5, repository: { id: 'repo-1', name: 'app' }, draft: true, author: { login: 'acc-2', isBot: false } });
        expect(p.headSha).toBeUndefined();
    });

    it.each([
        ['pr:opened', 'opened'],
        ['pr:from_ref_updated', 'synchronize'],
        ['pr:merged', 'closed'],
        ['pr:declined', 'closed'],
    ])('Data Center %s is %s with the full head', async (event, expected) => {
        const t = build();
        await run(t.handler, event, dcPr());
        const [p] = t.written();
        expect(p).toMatchObject({ event: expected, prNumber: 9, repository: { id: '7' }, headSha: SHA, draft: false });
    });

    it('takes the 64-character head of a SHA-256 repository, from a pull request and from a push', async () => {
        const sha256 = 'e'.repeat(64);
        const dc = build();
        const pr = dcPr();
        await run(dc.handler, 'pr:opened', { ...pr, pullrequest: { ...pr.pullrequest, fromRef: { latestCommit: sha256 } } });
        expect(dc.written()[0]).toMatchObject({ event: 'opened', headSha: sha256 });
        const cloud = build();
        await run(cloud.handler, 'repo:push', {
            isDataCenterEvent: false,
            repository: { uuid: '{repo-1}', name: 'app', full_name: 'ws/app' },
            push: { changes: [{ new: { type: 'branch', name: 'main', target: { hash: sha256 } } }] },
        });
        expect(cloud.written()[0]).toMatchObject({ branch: 'main', headSha: sha256 });
    });

    it('writes nothing without the gate, and does not take Runtime-only events', async () => {
        const t = build(false);
        await run(t.handler, 'pullrequest:created', cloudPr());
        expect(t.written()).toHaveLength(0);
        expect(t.handler.canHandle({ platformType: PlatformType.BITBUCKET, event: 'repo:push' } as any)).toBe(false);
        expect(build().handler.canHandle({ platformType: PlatformType.BITBUCKET, event: 'repo:push' } as any)).toBe(true);
    });

    it('a new Cloud `@kody runtime` comment is a comment event, not a chat or review', async () => {
        const t = build();
        await run(t.handler, 'pullrequest:comment_created', cloudPr({ comment: { id: 77, content: { raw: '@kody runtime' } } }));
        const [p] = t.written();
        expect(p).toMatchObject({ event: 'comment', commenter: { id: 'u-1', login: 'acc-1' }, commentId: '77', prNumber: 5 });
        expect(t.chat.execute).not.toHaveBeenCalled();
        expect(t.enqueueReview.execute).not.toHaveBeenCalled();
    });

    it('a Data Center `@kody runtime` comment names its author', async () => {
        const t = build();
        await run(t.handler, 'pr:comment:added', dcPr({ comment: { id: 12, text: '@kody runtime', author: { id: 3, name: 'dev', type: 'NORMAL' } } }));
        expect(t.written()[0]).toMatchObject({ event: 'comment', commenter: { id: '3', login: 'dev' }, commentId: '12' });
    });

    it('ignores a bot or service account asking', async () => {
        const cloud = build();
        await run(cloud.handler, 'pullrequest:comment_created', cloudPr({ actor: { type: 'app_user', uuid: '{b}' }, comment: { id: 1, content: { raw: '@kody runtime' } } }));
        const dc = build();
        await run(dc.handler, 'pr:comment:added', dcPr({ comment: { id: 2, text: '@kody runtime', author: { id: 4, name: 'svc', type: 'SERVICE' } } }));
        expect(cloud.written()).toHaveLength(0);
        expect(dc.written()).toHaveLength(0);
        expect(cloud.chat.execute).not.toHaveBeenCalled();
    });

    it('records a Cloud push to the default branch only', async () => {
        const push = (name: string) => ({
            isDataCenterEvent: false,
            repository: { uuid: '{repo-1}', name: 'app', full_name: 'ws/app' },
            push: { changes: [{ new: { type: 'branch', name, target: { hash: SHA } } }] },
        });
        const t = build();
        await run(t.handler, 'repo:push', push('feature'));
        expect(t.outbox.create).not.toHaveBeenCalled();
        await run(t.handler, 'repo:push', push('main'));
        expect(observed(t.outbox.create.mock.calls[0][0])).toMatchObject({ branch: 'main', headSha: SHA, repository: { id: 'repo-1' } });
        expect(t.codeManagement.getDefaultBranch).toHaveBeenCalledWith(expect.objectContaining({ strict: true }));
    });

    it('records a Data Center push to the default branch, not a deletion', async () => {
        const t = build();
        const payload = (type: string) => ({
            isDataCenterEvent: true,
            repository: { id: 7, name: 'app', slug: 'app', project: { key: 'PRJ' } },
            changes: [{ ref: { type: 'BRANCH', displayId: 'main' }, toHash: SHA, type }],
        });
        await run(t.handler, 'repo:refs_changed', payload('DELETE'));
        expect(t.outbox.create).not.toHaveBeenCalled();
        await run(t.handler, 'repo:refs_changed', payload('UPDATE'));
        expect(observed(t.outbox.create.mock.calls[0][0])).toMatchObject({ branch: 'main', headSha: SHA, repository: { id: '7' } });
    });
});
