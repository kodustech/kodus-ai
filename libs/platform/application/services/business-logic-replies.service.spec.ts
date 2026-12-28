import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { DEFAULT_BUSINESS_LOGIC_SETTINGS } from '@libs/agents/business-validation/settings';

import { BusinessLogicReplies } from './business-logic-replies.service';

const run = {
    id: 'run-1',
    organizationId: 'org-1',
    repositoryId: 'repo-1',
    pullRequestNumber: 47,
    outcome: 'validated',
    headSha: 'abc1234',
    comment: { id: 501 },
    trackers: ['Linear'],
    unseenFiles: [],
    references: [
        {
            kind: 'key',
            id: 'SAA-96',
            raw: 'SAA-96',
            source: 'title',
            intent: 'closes',
        },
    ],
    attempts: [{ reference: 'SAA-96', tracker: 'Linear', status: 'found' }],
    door: 'auto',
    createdAt: new Date(),
    tasks: [
        {
            tracker: 'Linear',
            id: 'SAA-96',
            url: 'https://linear.app/acme/issue/SAA-96',
            readAt: '2026-10-05T12:00:00Z',
            passed: false,
            requirements: [
                {
                    requirement: 'Order persists after reload',
                    state: 'met',
                    evidence: [],
                    confidence: 'high',
                },
                {
                    requirement: 'Keyboard reordering',
                    state: 'missing',
                    evidence: [],
                    confidence: 'high',
                },
            ],
            outOfScope: [],
        },
    ],
};

const request = {
    organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
    repository: { id: 'repo-1', name: 'notes' },
    pullRequest: { number: 47 },
    platformType: PlatformType.GITHUB,
    diff: '',
};

function build(intent: any, revalidated?: any, latest: any = run) {
    const service = {
        classifyReply: jest.fn(async () => intent),
        inTeamLanguage: jest.fn(async (_org: unknown, text: string) => text),
        tryRead: jest.fn(async (_org: unknown, id: string) => ({
            status: id === 'SAA-102' ? 'found' : 'not_found',
        })),
        validate: jest.fn(async () => revalidated),
    };
    const publisher = {
        configFor: jest.fn(async () => ({
            settings: DEFAULT_BUSINESS_LOGIC_SETTINGS,
            enabled: true,
        })),
        withRepository: jest.fn((r: unknown) => r),
        headShaOf: jest.fn(async () => 'def5678'),
        publish: jest.fn(async (input: any) => ({
            outcome: input.result.outcome,
            comment: 'updated',
        })),
    };
    const runs = { latestForPullRequest: jest.fn(async () => latest) };
    return {
        replies: new BusinessLogicReplies(
            service as any,
            publisher as any,
            runs as any,
        ),
        service,
        publisher,
    };
}

describe('BusinessLogicReplies', () => {
    it('leaves a question to the chat', async () => {
        const { replies } = build({ intent: 'other' });
        await expect(
            replies.handle({
                request,
                message: 'Keyboard reordering: why?',
                sender: { login: 'nina' },
            }),
        ).resolves.toEqual({ handled: false });
    });

    it('never asks the classifier about a comment that does not answer the Business Logic comment', async () => {
        const { replies, service } = build({
            intent: 'dispute',
            findings: [1],
        });
        await expect(
            replies.handle({
                request,
                message: '@kody can you explain the caching in this PR?',
                sender: { login: 'nina' },
            }),
        ).resolves.toEqual({ handled: false });
        expect(service.classifyReply).not.toHaveBeenCalled();
    });

    it("reads a reply in the comment's own thread, a quote of it or the task's id as an answer", async () => {
        for (const reply of [
            { message: 'out of scope', threadId: '501' },
            {
                message:
                    '> **Business Logic**: 1 missing\n\nout of scope for now',
            },
            { message: 'SAA-96 is out of scope here' },
        ]) {
            const { replies, service } = build({ intent: 'other' });
            await replies.handle({
                request,
                sender: { login: 'nina' },
                ...reply,
            });
            expect(service.classifyReply).toHaveBeenCalled();
        }
    });

    it('leaves a question that only uses a state word, or a longer id, to the chat', async () => {
        for (const message of [
            'why is the null check missing in foo.ts?',
            'SAA-961 is a different task',
        ]) {
            const { replies, service } = build({ intent: 'other' });
            await replies.handle({
                request,
                sender: { login: 'nina' },
                message,
            });
            expect(service.classifyReply).not.toHaveBeenCalled();
        }
    });

    it('reads a reply that names an open finding by the state the comment shows it in', async () => {
        // The comment labels rows MISSING, PARTIAL…; "AC #2 MISSING is
        // wrong" answers it even without the task id or a quote.
        for (const message of [
            '@kody AC #2 MISSING is wrong: the drag handle takes arrow keys',
            '@kody the MISSING row is covered in useDrag.ts',
        ]) {
            const { replies, service } = build({ intent: 'other' });
            await replies.handle({
                request,
                sender: { login: 'nina' },
                message,
            });
            expect(service.classifyReply).toHaveBeenCalled();
        }
    });

    it('leaves a state label no open finding is in, or a constant, to the chat', async () => {
        for (const message of [
            '@kody why is it PARTIAL?',
            '@kody where does MISSING_FIELD come from?',
        ]) {
            const { replies, service } = build({ intent: 'other' });
            await replies.handle({
                request,
                sender: { login: 'nina' },
                message,
            });
            expect(service.classifyReply).not.toHaveBeenCalled();
        }
    });

    it('asks who the sender is only when a reply accepts', async () => {
        const access = jest.fn(async () => ({ canWrite: false }));
        const { replies, publisher } = build({
            intent: 'accept',
            findings: [1],
        });
        const result = await replies.handle({
            request,
            message: 'Keyboard reordering is out of scope',
            sender: { login: 'rafa', access },
        });
        expect(access).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({ handled: true });
        expect(publisher.publish).not.toHaveBeenCalled();

        const quiet = jest.fn();
        const other = build({ intent: 'other' });
        await other.replies.handle({
            request,
            message: 'what does this PR do?',
            sender: { login: 'rafa', access: quiet },
        });
        expect(quiet).not.toHaveBeenCalled();
    });

    it('accepts nothing when the access lookup fails', async () => {
        const { replies, publisher } = build({
            intent: 'accept',
            findings: [1],
        });
        const result = await replies.handle({
            request,
            message: 'Keyboard reordering is out of scope',
            sender: {
                login: 'rafa',
                access: async () => {
                    throw new Error('502');
                },
            },
        });
        expect(result).toMatchObject({
            handled: true,
            reply: expect.stringContaining('nothing was accepted'),
        });
        expect(publisher.publish).not.toHaveBeenCalled();
    });

    it('records who accepted (UC-37)', async () => {
        const { replies, publisher } = build({
            intent: 'accept',
            findings: [1],
        });

        const result = await replies.handle({
            request,
            message: 'Keyboard reordering is out of scope',
            sender: { login: 'rafa' },
        });

        expect(result).toMatchObject({
            handled: true,
            reply: expect.stringContaining('accepted by @rafa'),
        });
        expect(publisher.publish).toHaveBeenCalled();
    });

    it("never lets the PR's author accept its own requirements", async () => {
        const { replies, publisher } = build({
            intent: 'accept',
            findings: [1],
        });

        const result = await replies.handle({
            request,
            message: 'Keyboard reordering is out of scope',
            sender: { login: 'rafa', canWrite: true, isAuthor: true },
        });

        expect(result).toMatchObject({
            handled: true,
            reply: expect.stringContaining('ask a reviewer'),
        });
        expect(publisher.publish).not.toHaveBeenCalled();
    });

    it('refuses someone without write access to the repository', async () => {
        const { replies, publisher } = build({
            intent: 'accept',
            findings: [1],
        });

        const result = await replies.handle({
            request,
            message: 'Keyboard reordering is out of scope',
            sender: { login: 'drive-by', canWrite: false },
        });

        expect(result).toMatchObject({
            reply: expect.stringContaining('write access'),
        });
        expect(publisher.publish).not.toHaveBeenCalled();
    });

    it.each([PlatformType.GITHUB, PlatformType.GITLAB])(
        'never talks about a check, on any platform (%s)',
        async (platformType) => {
            const { replies } = build({ intent: 'accept', findings: [1] });

            const result = await replies.handle({
                request: { ...request, platformType },
                message: 'Keyboard reordering is out of scope',
                sender: { login: 'Nina' },
            });

            expect(result.handled && result.reply).not.toMatch(
                /kody\/business-logic|check/,
            );
        },
    );

    it("marks a reviewer's acceptance, checks the task it moved to exists, and says nothing is left to merge", async () => {
        const { replies, service, publisher } = build({
            intent: 'accept',
            findings: [1],
            movedTo: 'SAA-102',
        });

        const result = await replies.handle({
            request,
            message: 'Keyboard reordering is out of scope, split into SAA-102.',
            sender: { login: 'nina' },
        });

        expect(service.tryRead).toHaveBeenCalledWith(
            expect.anything(),
            'SAA-102',
            expect.anything(),
        );
        const published = publisher.publish.mock.calls[0][0];
        expect(published.trigger).toBe('accepted');
        const keyboard =
            published.result.outcome.checks[0].verdict.requirements[1];
        expect(keyboard.accepted).toMatchObject({
            by: 'nina',
            movedTo: 'SAA-102',
        });
        expect(published.result.outcome.passed).toBe(true);
        // The run it answers is carried, so the next re-check compares with
        // the same lookups and says "same result" when nothing moved (#2423).
        expect(published.result.attempts).toEqual(run.attempts);
        expect(published.result.references).toEqual(run.references);
        expect(result).toMatchObject({
            handled: true,
            reply: expect.stringContaining('Nothing is left to merge'),
        });
    });

    it('says a task Kody never checked is still open after an acceptance, and keeps it and the thin task in the comment (#2724, #2747)', async () => {
        const notJudged = [
            {
                tracker: 'Linear',
                id: 'SAA-97',
                timeout: { model: 'gpt-5.5', seconds: 300 },
            },
        ];
        const thinTasks = [
            {
                tracker: 'Linear',
                id: 'SAA-98',
                unreadDocuments: ['qa.md (over the 3-document limit)'],
            },
        ];
        const { replies, publisher } = build(
            { intent: 'accept', findings: [1] },
            undefined,
            { ...run, notJudged, thinTasks },
        );

        const result = await replies.handle({
            request,
            message: 'Keyboard reordering is out of scope',
            sender: { login: 'nina' },
        });

        const { outcome } = publisher.publish.mock.calls[0][0].result;
        expect(outcome.passed).toBe(true);
        expect(outcome.notJudged).toEqual([
            {
                task: { tracker: 'Linear', id: 'SAA-97' },
                timeout: { model: 'gpt-5.5', seconds: 300 },
            },
        ]);
        expect(outcome.thinTasks).toEqual(thinTasks);
        expect(result).toMatchObject({
            handled: true,
            reply: "Got it. I marked “Keyboard reordering” as accepted by @nina and updated the table above. **SAA-98** has no acceptance criteria Kody could read: add them, then comment `@kody -v business-logic`. **SAA-97** wasn't checked yet: comment `@kody -v business-logic` to check it.",
        });
    });

    it("never says nothing is left while a document of the task wasn't read (#2724 QA retest)", async () => {
        const [task] = run.tasks;
        const { replies } = build(
            { intent: 'accept', findings: [1] },
            undefined,
            {
                ...run,
                tasks: [
                    {
                        ...task,
                        unreadDocuments: [
                            'qa __bold__ _x_ 1.md (over the 3-document limit)',
                        ],
                    },
                ],
            },
        );

        const result = await replies.handle({
            request,
            message: 'Keyboard reordering is out of scope',
            sender: { login: 'nina' },
        });

        expect(result).toMatchObject({
            handled: true,
            reply: "Got it. I marked “Keyboard reordering” as accepted by @nina and updated the table above. **SAA-96** isn't fully checked: Kody didn't read `qa __bold__ _x_ 1.md (over the 3-document limit)`, so requirements in it may be missing from this PR.",
        });
    });

    it('never says nothing is left with only a thin task beside the met one (#2724)', async () => {
        const { replies } = build(
            { intent: 'accept', findings: [1] },
            undefined,
            {
                ...run,
                thinTasks: [{ tracker: 'Linear', id: 'SAA-98' }],
            },
        );

        const result = await replies.handle({
            request,
            message: 'Keyboard reordering is out of scope',
            sender: { login: 'nina' },
        });

        expect(result).toMatchObject({
            handled: true,
            reply: 'Got it. I marked “Keyboard reordering” as accepted by @nina and updated the table above. **SAA-98** has no acceptance criteria Kody could read: add them, then comment `@kody -v business-logic`.',
        });
    });

    it('still says other requirements block the merge when a task also went unchecked (#2747)', async () => {
        const [task] = run.tasks;
        const { replies } = build(
            { intent: 'accept', findings: [1] },
            undefined,
            {
                ...run,
                tasks: [
                    {
                        ...task,
                        requirements: [
                            ...task.requirements,
                            {
                                requirement: 'Undo the last move',
                                state: 'missing',
                                evidence: [],
                                confidence: 'high',
                            },
                        ],
                    },
                ],
                notJudged: [{ tracker: 'Linear', id: 'SAA-97' }],
            },
        );

        const result = await replies.handle({
            request,
            message: 'Keyboard reordering is out of scope',
            sender: { login: 'nina' },
        });

        expect(result).toMatchObject({
            handled: true,
            reply: "Got it. I marked “Keyboard reordering” as accepted by @nina and updated the table above. Other requirements are still listed to merge. **SAA-97** wasn't checked yet: comment `@kody -v business-logic` to check it.",
        });
    });

    it('re-checks a dispute with what the author pointed at and says whether it changed (UC-38)', async () => {
        const revalidated = {
            outcome: {
                kind: 'validated',
                checks: [
                    {
                        task: { tracker: 'Linear', id: 'SAA-96' },
                        verdict: {
                            needsMoreInfo: false,
                            summary: '',
                            requirements: [
                                {
                                    requirement: 'Keyboard reordering',
                                    state: 'missing',
                                    evidence: [],
                                    note: 'useDrag.ts handles pointer events only; no key handler.',
                                    confidence: 'high',
                                },
                            ],
                            outOfScope: [],
                        },
                        passed: false,
                        readAt: 'x',
                    },
                ],
                thinTasks: [],
                passed: false,
                unseenFiles: [],
            },
            references: [],
            attempts: [],
            trackers: ['Linear'],
        };
        const { replies, service } = build(
            {
                intent: 'dispute',
                findings: [1],
                files: ['useDrag.ts'],
                claim: 'covered in useDrag.ts',
            },
            revalidated,
        );

        const result = await replies.handle({
            request,
            message: 'Keyboard reordering is covered in useDrag.ts',
            sender: { login: 'rafa' },
        });

        expect(service.validate).toHaveBeenCalledWith(
            expect.objectContaining({
                door: 'command',
                taskInput: 'https://linear.app/acme/issue/SAA-96',
                authorClaim: {
                    claim: 'covered in useDrag.ts',
                    requirements: ['Keyboard reordering'],
                    files: ['useDrag.ts'],
                },
            }),
        );
        expect(
            revalidated.outcome.checks[0].verdict.requirements[0],
        ).toMatchObject({
            disputed: 'upheld',
        });
        expect(result).toMatchObject({
            handled: true,
            reply: expect.stringContaining('still MISSING'),
        });
    });

    it('re-checks a dispute with the id when the task link is not one the parser reads back', async () => {
        const { replies, service } = build(
            {
                intent: 'dispute',
                findings: [1],
                files: [],
                claim: 'covered',
            },
            { outcome: { kind: 'skipped', reason: 'x', message: 'x' } },
            {
                ...run,
                tasks: [
                    {
                        ...run.tasks[0],
                        tracker: 'Tickets',
                        id: 'OPS-12',
                        url: 'https://app.asana.com/0/1201/1207',
                    },
                ],
            },
        );

        await replies.handle({
            request,
            message: 'OPS-12 is covered',
            sender: { login: 'rafa' },
        });

        expect(service.validate).toHaveBeenCalledWith(
            expect.objectContaining({ taskInput: 'OPS-12' }),
        );
    });

    it('accepts nothing when the task it moved to does not exist', async () => {
        const { replies, publisher } = build({
            intent: 'accept',
            findings: [1],
            movedTo: 'SAA-999',
        });

        const result = await replies.handle({
            request,
            message: 'Keyboard reordering moved to SAA-999',
            sender: { login: 'nina' },
        });

        expect(publisher.publish).not.toHaveBeenCalled();
        expect(result).toMatchObject({
            handled: true,
            reply: expect.stringContaining("couldn't find SAA-999"),
        });
    });

    it('refuses an acceptance from someone without write access (GitHub)', async () => {
        const { replies, publisher } = build({
            intent: 'accept',
            findings: [1],
        });

        const result = await replies.handle({
            request,
            message: 'Keyboard reordering is out of scope',
            sender: { login: 'drive-by', canWrite: false },
        });

        expect(publisher.publish).not.toHaveBeenCalled();
        expect(result).toMatchObject({
            handled: true,
            reply: expect.stringContaining('write access'),
        });
    });
});
