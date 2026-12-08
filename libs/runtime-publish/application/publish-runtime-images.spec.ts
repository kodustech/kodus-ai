import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { publishKey, type ReportPath, type RuntimePublishRequested, type RuntimeRunReport } from '@libs/runtime/run';

import { toPublishRepository } from '../infrastructure/integration-config-repository.resolver';
import type { CodeManagementPort } from '../domain/runtime-publish.ports';
import { InMemoryCommentSlotStore, InMemoryPublicationStore, InMemoryRunTargetStore } from '../testing';
import type { EvidenceImagesPort } from './evidence-images';
import { PublishRuntimeRequestUseCase } from './publish-runtime-request.use-case';

const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('@libs/core/log/logger', () => ({ createLogger: () => logger }));

const RUN_ID = '0b9f4c1e-8d2a-4f6b-9a3c-1e2d3f4a5b6c';
const HEAD = 'a'.repeat(40);
const REQUESTED = '2026-12-08T11:00:00.000Z';
const IMG = (c: string) => `https://api.kodus.test/runtime/public/evidence/${c.repeat(43)}`;

const browserRegression: ReportPath = {
    entryPoint: 'GET /',
    probeId: 'orders-page',
    verdict: 'finding',
    findingKind: 'behavior_change',
    intent: 'unintended',
    base: { browser: { passed: 4, total: 4 } },
    pr: { browser: { passed: 3, total: 4 } },
    browserStep: { index: 3, kind: 'expectText', target: '#orders', outcome: 'fails_on_pr' },
};

const report = (paths: ReportPath[]): RuntimeRunReport => ({
    state: 'regression',
    verdictState: 'regression',
    headSha: HEAD,
    requestedAt: REQUESTED,
    paths,
    uncovered: [],
    blockedOutbound: [],
});

const message = (r: RuntimeRunReport): RuntimePublishRequested => ({
    runId: RUN_ID,
    attempt: 1,
    kind: 'comment',
    key: publishKey(RUN_ID, 1, 'comment'),
    correlationId: 'corr-1',
    report: r,
});

class PostedComments implements Pick<CodeManagementPort, 'createIssueComment' | 'updateIssueComment' | 'getAllCommentsInPullRequest' | 'createResponseToComment' | 'getTypeIntegration'> {
    readonly bodies: string[] = [];
    async getTypeIntegration() {
        return PlatformType.GITHUB;
    }
    async createIssueComment(params: { body: string }) {
        this.bodies.push(params.body);
        return { id: this.bodies.length };
    }
    async updateIssueComment() {
        return null;
    }
    async getAllCommentsInPullRequest() {
        return [];
    }
    async createResponseToComment() {
        return null;
    }
}

async function setup(images?: EvidenceImagesPort) {
    const targets = new InMemoryRunTargetStore();
    await targets.record({
        runId: RUN_ID,
        attempt: 1,
        organizationId: 'org-a',
        teamId: 'team-a',
        repositoryId: 'repo-1',
        repositoryName: 'widgets',
        repositoryFullName: 'acme/widgets',
        platform: PlatformType.GITHUB,
        pullRequestNumber: 42,
        headSha: HEAD,
    });
    const pr = new PostedComments();
    const useCase = new PublishRuntimeRequestUseCase(
        targets,
        new InMemoryPublicationStore(),
        new InMemoryCommentSlotStore(),
        { resolve: async () => toPublishRepository({ id: 'repo-1', name: 'widgets', full_name: 'acme/widgets' }) },
        pr as unknown as CodeManagementPort,
        { getAdapter: () => ({}) as any },
        undefined,
        'https://app.kodus.test',
        undefined,
        { maxWaitMs: 0 },
        undefined,
        undefined,
        undefined,
        images,
    );
    return { pr, useCase };
}

beforeEach(() => jest.clearAllMocks());

describe('the report comment embeds the screenshots of browser findings', () => {
    it('asks for images for the Run target org and the browser findings, and renders them under the finding', async () => {
        const images = { imagesFor: jest.fn().mockResolvedValue({ 'orders-page': { base: IMG('a'), pr: IMG('b') } }) };
        const t = await setup(images);
        await t.useCase.execute(message(report([browserRegression])));
        expect(images.imagesFor).toHaveBeenCalledWith({ organizationId: 'org-a', runId: RUN_ID, requestedAt: REQUESTED, probeIds: ['orders-page'] });
        expect(t.pr.bodies[0]).toContain(`| <img src="${IMG('a')}" width="400" alt="Screenshot on main"> | <img src="${IMG('b')}" width="400" alt="Screenshot on this PR"> |`);
    });

    it('never asks for a report without browser findings', async () => {
        const images = { imagesFor: jest.fn().mockResolvedValue({}) };
        const t = await setup(images);
        await t.useCase.execute(
            message(report([{ entryPoint: 'POST /orders', probeId: 'p', verdict: 'finding', findingKind: 'behavior_change', intent: 'unintended', base: { status: 400 }, pr: { status: 500 } }])),
        );
        expect(images.imagesFor).not.toHaveBeenCalled();
        expect(t.pr.bodies[0]).not.toContain('<img');
    });

    it('a failure to mint leaves the images out; the report is still posted', async () => {
        const images = { imagesFor: jest.fn().mockRejectedValue(new Error('db down')) };
        const t = await setup(images);
        const out = await t.useCase.execute(message(report([browserRegression])));
        expect(out.outcome).toBe('published');
        expect(t.pr.bodies[0]).not.toContain('<img');
        expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('screenshot links') }));
    });

    it('without the port the comment is what it was', async () => {
        const t = await setup();
        await t.useCase.execute(message(report([browserRegression])));
        expect(t.pr.bodies[0]).not.toContain('<img');
    });
});
