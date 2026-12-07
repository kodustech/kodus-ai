import { summarizeIntent, summarizeStatus } from './insights';
import { parseIntentBucket, pullRequestsIn } from './intent-pull-requests';
import { pullRequestView } from './pull-request-view';
import type { ValidationRunRecord } from './validation-run.repository';

let seq = 0;
const run = (overrides: Partial<ValidationRunRecord>): ValidationRunRecord => ({
    id: String(++seq),
    organizationId: 'org-1',
    teamId: 'team-1',
    repositoryId: 'repo-1',
    pullRequestNumber: seq,
    door: 'auto',
    outcome: 'validated',
    references: [],
    attempts: [],
    trackers: ['Linear'],
    tasks: [],
    unseenFiles: [],
    createdAt: new Date('2026-10-05T12:00:00Z'),
    ...overrides,
});

const task = (requirements: any[] = [], outOfScope: any[] = []) => ({
    tracker: 'Linear',
    id: 'SAA-96',
    readAt: '2026-10-05T12:00:00Z',
    passed: true,
    requirements,
    outOfScope,
});

describe('summarizeStatus', () => {
    it("counts checked PRs, how many met their task and what couldn't be read", () => {
        const status = summarizeStatus([
            run({ passed: true, tasks: [task()] }),
            run({ passed: false, tasks: [task()] }),
            run({ outcome: 'skipped', skipReason: 'task_not_found' }),
            run({ outcome: 'skipped', skipReason: 'no_reference' }),
        ]);
        expect(status.state).toBe('working');
        expect(status.lastTaskRead).toMatchObject({
            id: 'SAA-96',
            tracker: 'Linear',
        });
        expect(status.stats).toMatchObject({
            pullRequestsChecked: 2,
            metRate: 0.5,
            couldntRead: 1,
            couldntReadByReason: { task_not_found: 1 },
        });
    });

    // QA of #2681: two PRs skipped as too large for the model, and the card
    // showed only "Working · 4 PRs in 30 days" (#2233).
    it('counts a PR too large for the model among those it could not read', () => {
        const status = summarizeStatus([
            run({ passed: true, tasks: [task()] }),
            run({ outcome: 'skipped', skipReason: 'too_large_for_model' }),
            run({ outcome: 'skipped', skipReason: 'too_large_for_model' }),
        ]);
        expect(status.stats).toMatchObject({
            couldntRead: 2,
            couldntReadByReason: { too_large_for_model: 2 },
        });
    });

    it('counts a PR the model could not judge, so a slow model shows on the card (#2747)', () => {
        const status = summarizeStatus([
            run({ passed: true, tasks: [task()] }),
            run({ outcome: 'skipped', skipReason: 'judge_timeout' }),
            run({ outcome: 'skipped', skipReason: 'judge_failed' }),
            run({ outcome: 'skipped', skipReason: 'no_reference' }),
        ]);
        expect(status.stats).toMatchObject({
            couldntRead: 2,
            couldntReadByReason: { judge_timeout: 1, judge_failed: 1 },
        });
    });

    it("says paused when the tracker stopped answering and hasn't answered since (UC-06)", () => {
        const status = summarizeStatus([
            run({
                outcome: 'skipped',
                skipReason: 'tracker_unavailable',
                attempts: [
                    { reference: 'SAA-1', tracker: 'Linear', status: 'error' },
                ],
                createdAt: new Date('2026-10-05T12:00:00Z'),
            }),
            run({
                outcome: 'skipped',
                skipReason: 'tracker_unavailable',
                attempts: [
                    { reference: 'SAA-2', tracker: 'Linear', status: 'error' },
                ],
                createdAt: new Date('2026-10-05T10:42:00Z'),
            }),
            run({
                passed: true,
                tasks: [task()],
                createdAt: new Date('2026-10-05T09:00:00Z'),
            }),
        ]);
        expect(status.state).toBe('paused');
        expect(status.paused).toMatchObject({
            tracker: 'Linear',
            since: '2026-10-05T10:42:00.000Z',
            uncheckedPullRequests: 2,
        });
    });

    it('counts PRs that referenced git issues no connected tracker reads (UC-07)', () => {
        const status = summarizeStatus([
            run({
                outcome: 'skipped',
                skipReason: 'no_capable_tracker',
                references: [
                    {
                        kind: 'git_issue',
                        id: '183',
                        raw: '#183',
                        source: 'body',
                        intent: 'closes',
                    },
                ],
            }),
        ]);
        expect(status.pointsElsewhere).toEqual({
            pullRequests: 1,
            kind: 'git_issue',
        });
    });

    it('stops counting issues no tracker read once one is read', () => {
        const issue = {
            kind: 'git_issue' as const,
            id: '183',
            raw: '#183',
            source: 'body' as const,
            intent: 'closes' as const,
        };
        const status = summarizeStatus([
            run({
                createdAt: new Date('2026-10-06T12:00:00Z'),
                references: [issue],
                attempts: [
                    {
                        reference: '183',
                        tracker: 'Git Issues',
                        status: 'found',
                    },
                ] as any,
                tasks: [task()],
            }),
            run({
                outcome: 'skipped',
                skipReason: 'no_capable_tracker',
                references: [issue],
            }),
        ]);
        expect(status.pointsElsewhere).toBeUndefined();
    });

    it('keeps counting when the run read another task, not the issue', () => {
        const issue = {
            kind: 'git_issue' as const,
            id: '183',
            raw: '#183',
            source: 'body' as const,
            intent: 'closes' as const,
        };
        const status = summarizeStatus([
            run({
                createdAt: new Date('2026-10-06T12:00:00Z'),
                references: [
                    issue,
                    {
                        kind: 'key',
                        id: 'SAA-96',
                        raw: 'SAA-96',
                        source: 'title',
                        intent: 'closes',
                    } as any,
                ],
                attempts: [
                    { reference: 'SAA-96', tracker: 'Linear', status: 'found' },
                ] as any,
                tasks: [task()],
            }),
            run({
                outcome: 'skipped',
                skipReason: 'no_capable_tracker',
                references: [issue],
            }),
        ]);
        expect(status.pointsElsewhere).toEqual({
            pullRequests: 1,
            kind: 'git_issue',
        });
    });

    it('measures agreement as the flagged findings nobody waived or overturned', () => {
        const status = summarizeStatus([
            run({
                tasks: [
                    task([
                        {
                            requirement: 'a',
                            state: 'missing',
                            evidence: [],
                            confidence: 'high',
                        },
                        {
                            requirement: 'b',
                            state: 'missing',
                            evidence: [],
                            confidence: 'high',
                            accepted: { by: 'nina', at: 'x' },
                        },
                        {
                            requirement: 'c',
                            state: 'met',
                            evidence: [],
                            confidence: 'high',
                            previousState: 'missing',
                        },
                        {
                            requirement: 'd',
                            state: 'met',
                            evidence: [],
                            confidence: 'high',
                            disputed: 'overturned',
                        },
                    ]),
                ],
            }),
        ]);
        expect(status.stats.agreedRate).toBe(0.5);
    });
});

describe('summarizeIntent (UC-42)', () => {
    it('splits met rate by who wrote the code and lists what is most often missed', () => {
        const cockpit = summarizeIntent([
            run({
                passed: true,
                author: { kind: 'person' },
                tasks: [task([], [{ change: 'pagination', evidence: [] }])],
            }),
            run({
                passed: false,
                author: { kind: 'agent', agent: 'Claude Code' },
                tasks: [
                    task([
                        {
                            requirement: 'empty state',
                            state: 'missing',
                            evidence: [],
                            confidence: 'high',
                            topic: 'empty_and_error_states',
                        },
                    ]),
                ],
            }),
            run({ outcome: 'skipped', skipReason: 'no_reference' }),
        ]);
        expect(cockpit.pullRequests).toBe(2);
        expect(cockpit.metRate).toBe(0.5);
        expect(cockpit.notInTaskRate).toBe(0.5);
        expect(cockpit.withoutTaskRate).toBeCloseTo(1 / 3);
        expect(cockpit.byAuthor).toEqual(
            expect.arrayContaining([
                { author: 'People', pullRequests: 1, metRate: 1 },
                { author: 'Claude Code', pullRequests: 1, metRate: 0 },
            ]),
        );
        expect(cockpit.mostMissed).toEqual([
            { topic: 'empty_and_error_states', pullRequests: 1 },
        ]);
        expect(cockpit.byTeam[0]).toMatchObject({
            teamId: 'team-1',
            pullRequests: 2,
        });
    });
});

const requirement = (overrides: Record<string, unknown>) => ({
    requirement: 'Audit each export',
    state: 'missing',
    evidence: [],
    confidence: 'high',
    ...overrides,
});
const accepted = { by: 'dana', at: '2026-10-05T12:00:00Z' };

describe("summarizeIntent · why PRs weren't checked", () => {
    it('sorts them into no task, a task Kody could not read, a task too thin and a PR Kody could not judge', () => {
        const cockpit = summarizeIntent([
            run({ passed: true, tasks: [task()] }),
            run({ outcome: 'skipped', skipReason: 'no_reference' }),
            run({ outcome: 'task_required', passed: false }),
            run({ outcome: 'skipped', skipReason: 'task_not_found' }),
            run({ outcome: 'skipped', skipReason: 'no_capable_tracker' }),
            run({ outcome: 'task_too_thin' }),
            run({ outcome: 'skipped', skipReason: 'judge_timeout' }),
            run({ outcome: 'skipped', skipReason: 'too_large_for_model' }),
        ]);

        expect(cockpit.ranOn).toBe(8);
        expect(cockpit.pullRequests).toBe(1);
        expect(cockpit.notChecked).toEqual({
            no_task: 2,
            couldnt_read: 2,
            too_thin: 1,
            couldnt_judge: 2,
        });
        expect(cockpit.notCheckedByReason).toMatchObject({
            couldnt_judge: { judge_timeout: 1, too_large_for_model: 1 },
            couldnt_read: { task_not_found: 1, no_capable_tracker: 1 },
        });
    });
});

describe('summarizeIntent · what became of the gaps Kody flagged', () => {
    it('tells the gaps the team fixed after the flag from those still open and those waived', () => {
        const cockpit = summarizeIntent([
            run({
                passed: false,
                tasks: [
                    task(
                        [
                            requirement({
                                state: 'met',
                                previousState: 'missing',
                            }),
                            requirement({
                                state: 'met',
                                previousState: 'partial',
                            }),
                            requirement({ state: 'missing' }),
                            requirement({
                                state: 'partial',
                                previousState: 'missing',
                            }),
                            requirement({ state: 'missing', accepted }),
                            requirement({
                                state: 'met',
                                disputed: 'overturned',
                            }),
                            requirement({ state: 'met' }),
                        ],
                        [
                            {
                                change: 'renames a column',
                                evidence: [],
                                accepted,
                            },
                        ],
                    ),
                ],
            }),
        ]);

        expect(cockpit.gaps).toEqual({
            flagged: 6,
            fixed: 2,
            open: 2,
            waived: 2,
        });
        expect(cockpit.notInTask).toEqual({ pullRequests: 1, accepted: 1 });
    });
});

describe('pullRequestsIn · the PRs behind a number', () => {
    const runs = [
        run({
            pullRequestNumber: 7,
            pullRequestTitle: 'Export the report as CSV',
            repositoryName: 'checkout',
            passed: false,
            createdAt: new Date('2026-10-06T12:00:00Z'),
            tasks: [
                task([
                    requirement({
                        requirement: 'Audit each export',
                        topic: 'audit_and_logging',
                    }),
                    requirement({ requirement: 'Export button', state: 'met' }),
                ]),
            ],
        }),
        run({
            pullRequestNumber: 8,
            passed: true,
            createdAt: new Date('2026-10-07T12:00:00Z'),
            tasks: [
                task([requirement({ state: 'met', previousState: 'missing' })]),
            ],
        }),
        run({
            pullRequestNumber: 9,
            outcome: 'skipped',
            skipReason: 'judge_timeout',
            createdAt: new Date('2026-10-08T12:00:00Z'),
        }),
    ];

    it('lists the PRs with a gap still open and names what each still misses', () => {
        const { pullRequests: rows, total } = pullRequestsIn(runs, 'gaps_open');

        expect(total).toBe(1);
        expect(rows).toEqual([
            expect.objectContaining({
                pullRequestNumber: 7,
                pullRequestTitle: 'Export the report as CSV',
                repositoryName: 'checkout',
                tasks: [expect.objectContaining({ id: 'SAA-96' })],
                details: [{ state: 'missing', text: 'Audit each export' }],
            }),
        ]);
    });

    it('lists the PRs whose gaps were fixed after the flag', () => {
        expect(
            pullRequestsIn(runs, 'gaps_fixed').pullRequests.map(
                (r) => r.pullRequestNumber,
            ),
        ).toEqual([8]);
    });

    it('lists the PRs Kody could not judge, with why', () => {
        expect(pullRequestsIn(runs, 'couldnt_judge').pullRequests).toEqual([
            expect.objectContaining({
                pullRequestNumber: 9,
                details: [{ text: 'judge_timeout' }],
            }),
        ]);
    });

    it('shows at most the list limit, and says how many there are', () => {
        const many = Array.from({ length: 5 }, (_, i) =>
            run({ pullRequestNumber: 100 + i, passed: true, tasks: [task()] }),
        );
        const { pullRequests, total } = pullRequestsIn(many, 'met', 2);
        expect(pullRequests).toHaveLength(2);
        expect(total).toBe(5);
    });

    it('lists the PRs that missed a topic, newest first', () => {
        expect(
            pullRequestsIn(runs, 'topic:audit_and_logging').pullRequests.map(
                (r) => r.pullRequestNumber,
            ),
        ).toEqual([7]);
        expect(
            pullRequestsIn(runs, 'met').pullRequests.map(
                (r) => r.pullRequestNumber,
            ),
        ).toEqual([8]);
    });
});

describe('pullRequestView · what the PR page shows (#2763)', () => {
    const at = (day: number) => new Date(`2026-10-0${day}T12:00:00Z`);

    it("shows the PR's latest check, with how many requirements the previous check had met", () => {
        const view = pullRequestView({
            latest: run({
                pullRequestNumber: 4,
                passed: false,
                headSha: 'b2',
                createdAt: at(6),
                tasks: [
                    task([
                        requirement({ state: 'met', previousState: 'missing' }),
                        requirement({ state: 'missing', requirement: 'Audit' }),
                    ]),
                ],
            }),
            previousValidated: run({
                pullRequestNumber: 4,
                passed: false,
                headSha: 'a1',
                createdAt: at(5),
                tasks: [task([requirement({}), requirement({})])],
            }),
            checks: 2,
        });

        expect(view).toMatchObject({
            status: 'gaps',
            headSha: 'b2',
            checks: 2,
            previous: { met: 0, total: 2 },
            tasks: [
                {
                    id: 'SAA-96',
                    requirements: [
                        expect.objectContaining({ state: 'met' }),
                        expect.objectContaining({
                            state: 'missing',
                            requirement: 'Audit',
                        }),
                    ],
                },
            ],
        });
    });

    it('says why a PR was not checked, by the same four reasons the Cockpit uses', () => {
        expect(
            pullRequestView({
                latest: run({
                    outcome: 'skipped',
                    skipReason: 'judge_timeout',
                }),
                checks: 1,
            }),
        ).toMatchObject({
            status: 'not_checked',
            notChecked: 'couldnt_judge',
            notCheckedReason: 'judge_timeout',
        });
    });

    it('names the documents a met task was checked without (#2724 QA)', () => {
        const unread = ['artifact #4 qa.md (over the 3-document limit)'];
        const view = pullRequestView({
            latest: run({
                outcome: 'validated',
                passed: true,
                tasks: [
                    {
                        tracker: 'GitHub',
                        id: '#81',
                        readAt: '2026-12-04T20:00:00.000Z',
                        passed: true,
                        requirements: [],
                        outOfScope: [],
                        unreadDocuments: unread,
                    },
                ],
            }),
            checks: 1,
        });

        // Passes, not met: what's in qa.md wasn't checked (#2724 QA retest).
        expect(view?.status).toBe('open');
        expect(view?.tasks[0].unreadDocuments).toEqual(unread);
    });

    it('names a task the judge ran out of time on beside a met one (#2747)', () => {
        const notJudged = [
            {
                tracker: 'Linear',
                id: 'KOD-2',
                timeout: { model: 'gpt-5.5', seconds: 300 },
            },
        ];
        const view = pullRequestView({
            latest: run({ outcome: 'validated', passed: true, notJudged }),
            checks: 1,
        });

        // Not met while a task wasn't checked: it passes, not all checked (#2747).
        expect(view?.status).toBe('open');
        expect(view?.notJudged).toEqual(notJudged);
    });

    it('names a task too thin to check beside a met one, with what Kody did not read (#2724)', () => {
        const thinTasks = [
            {
                tracker: 'GitHub',
                id: '#81',
                unreadDocuments: ['qa.md (over the 3-document limit)'],
            },
        ];
        const view = pullRequestView({
            latest: run({ outcome: 'validated', passed: true, thinTasks }),
            checks: 1,
        });

        // Not met while a task wasn't checked: it passes, not all checked (#2747).
        expect(view?.status).toBe('open');
        expect(view?.thinTasks).toEqual(thinTasks);
    });

    it('names the model and the limit of a judge that ran out of time (#2747 QA)', () => {
        const view = pullRequestView({
            latest: run({
                outcome: 'skipped',
                skipReason: 'judge_timeout',
                timeout: { model: 'deepseek-v4.1-flash', seconds: 300 },
            }),
            checks: 1,
        });

        expect(view?.notCheckedReason).toBe('judge_timeout');
        expect(view?.timeout).toEqual({
            model: 'deepseek-v4.1-flash',
            seconds: 300,
        });
    });

    it('names them on a skipped re-check too, under the result that stands', () => {
        const view = pullRequestView({
            latest: run({ outcome: 'validated', passed: true }),
            skippedSince: run({
                outcome: 'skipped',
                skipReason: 'judge_timeout',
                timeout: { seconds: 300 },
            }),
            checks: 2,
        });

        expect(view?.status).toBe('met');
        expect(view?.skippedSince?.timeout).toEqual({ seconds: 300 });
    });

    it('keeps the exact reason, so a PR naming too many tasks is not told it names none', () => {
        expect(
            pullRequestView({
                latest: run({
                    outcome: 'skipped',
                    skipReason: 'too_many_references',
                }),
                checks: 1,
            }),
        ).toMatchObject({
            notChecked: 'no_task',
            notCheckedReason: 'too_many_references',
        });
    });

    it('shows nothing for a PR Business Logic never ran on', () => {
        expect(pullRequestView({ checks: 0 })).toBeUndefined();
    });
});

describe('parseIntentBucket · a bucket from the query string', () => {
    it('refuses names an object would inherit, so none reaches a call', () => {
        for (const name of [
            'constructor',
            '__proto__',
            'toString',
            'hasOwnProperty',
        ]) {
            expect(parseIntentBucket(name)).toBeUndefined();
        }
        expect(parseIntentBucket('gaps_open')).toBe('gaps_open');
    });
});

describe('the standing result of a PR (QA of #2763)', () => {
    const at = (minute: number) =>
        new Date(`2026-12-04T20:${String(minute).padStart(2, '0')}:00Z`);
    const pass = (over: Partial<ValidationRunRecord> = {}) =>
        run({
            pullRequestNumber: 51,
            passed: true,
            createdAt: at(20),
            tasks: [task([requirement({ state: 'met' })])],
            ...over,
        });
    const skip = (
        skipReason: string,
        over: Partial<ValidationRunRecord> = {},
    ) =>
        run({
            pullRequestNumber: 51,
            outcome: 'skipped',
            skipReason,
            createdAt: at(21),
            ...over,
        });

    it('keeps a verdict when a later re-check was skipped, and says the re-check did not run', () => {
        const view = pullRequestView({
            latest: pass(),
            skippedSince: skip('too_large_for_model'),
            checks: 2,
        });

        expect(view?.status).toBe('met');
        expect(view?.checkedAt).toBe(at(20).toISOString());
        expect(view?.skippedSince).toEqual({
            checkedAt: at(21).toISOString(),
            notChecked: 'couldnt_judge',
            notCheckedReason: 'too_large_for_model',
        });
    });

    it('counts the PR as met in the Cockpit and its list after a skipped re-check', () => {
        const runs = [skip('tracker_unavailable'), pass()];

        const cockpit = summarizeIntent(runs);
        expect(cockpit.met).toBe(1);
        expect(cockpit.notChecked.couldnt_read).toBe(0);
        expect(pullRequestsIn(runs, 'met').total).toBe(1);
        expect(pullRequestsIn(runs, 'couldnt_read').total).toBe(0);
    });

    it('prefers the verdict written on the PR over a newer CLI check, which never writes there', () => {
        const runs = [
            run({
                pullRequestNumber: 51,
                door: 'cli',
                passed: false,
                createdAt: at(22),
                tasks: [task([requirement({ state: 'missing' })])],
            }),
            pass(),
        ];

        expect(pullRequestsIn(runs, 'met').total).toBe(1);
        expect(pullRequestsIn(runs, 'not_met').total).toBe(0);
    });

    it('still counts a PR only the CLI checked, and a PR never checked as not checked', () => {
        const runs = [
            run({ pullRequestNumber: 7, door: 'cli', passed: true }),
            skip('no_reference', { pullRequestNumber: 8 }),
        ];

        expect(pullRequestsIn(runs, 'met').total).toBe(1);
        expect(pullRequestsIn(runs, 'no_task').total).toBe(1);
    });

    it('counts a waived requirement of the previous check as met, as the card counts the current one', () => {
        const view = pullRequestView({
            latest: pass(),
            previousValidated: pass({
                passed: false,
                createdAt: at(10),
                tasks: [
                    task([
                        requirement({
                            state: 'missing',
                            accepted: { by: 'lead', at: '2026-12-04' },
                        }),
                        requirement({ state: 'missing' }),
                    ]),
                ],
            }),
            checks: 2,
        });

        expect(view?.previous).toEqual({ met: 1, total: 2 });
    });
});

describe('a preview posted from the settings page (review of #2900)', () => {
    it('stands as the verdict on the PR over an earlier review, though its door is the CLI', () => {
        const runs = [
            run({
                pullRequestNumber: 60,
                door: 'cli',
                previewId: 'preview-1',
                passed: true,
                createdAt: new Date('2026-12-04T20:20:00Z'),
            }),
            run({
                pullRequestNumber: 60,
                door: 'auto',
                passed: false,
                createdAt: new Date('2026-12-04T20:10:00Z'),
                tasks: [task([requirement({ state: 'missing' })])],
            }),
        ];

        expect(pullRequestsIn(runs, 'met').total).toBe(1);
        expect(pullRequestsIn(runs, 'not_met').total).toBe(0);
    });
});

describe('a pass that leaves a requirement open (QA retest of #2763)', () => {
    // A PARTIAL never fails the check (`taskPasses`), so the run passes.
    const partialPass = (over: Partial<ValidationRunRecord> = {}) =>
        run({
            pullRequestNumber: 85,
            passed: true,
            tasks: [
                task([
                    requirement({ requirement: 'Retry', state: 'met' }),
                    requirement({ requirement: 'Log', state: 'met' }),
                    requirement({ requirement: 'Backoff', state: 'partial' }),
                ]),
            ],
            ...over,
        });

    it('is not "Met" on the PR card, nor a gap to fix: it passes with something open, as Kody\'s comment says', () => {
        expect(
            pullRequestView({ latest: partialPass(), checks: 1 })?.status,
        ).toBe('open');
    });

    it('reads a "part of" PR that passes with a MISSING the same way, and says it is part of the task', () => {
        const partOf = partialPass({
            tasks: [
                {
                    ...task([
                        requirement({ requirement: 'Retry', state: 'met' }),
                        requirement({
                            requirement: 'Backoff',
                            state: 'missing',
                        }),
                    ]),
                    intent: 'part_of',
                },
            ],
        });

        const view = pullRequestView({ latest: partOf, checks: 1 });
        expect(view?.status).toBe('open');
        expect(view?.tasks[0].partOf).toBe(true);
    });

    it('keeps "gaps" for a check that fails: there is something to fix', () => {
        const failing = partialPass({
            passed: false,
            tasks: [task([requirement({ state: 'missing' })])],
        });

        const view = pullRequestView({ latest: failing, checks: 1 });
        expect(view?.status).toBe('gaps');
        expect(view?.tasks[0].partOf).toBeUndefined();
    });

    it('is counted once in the Cockpit: not met, with the gap still open', () => {
        const runs = [partialPass()];

        expect(summarizeIntent(runs).met).toBe(0);
        expect(pullRequestsIn(runs, 'met').total).toBe(0);
        expect(pullRequestsIn(runs, 'not_met').pullRequests[0].details).toEqual(
            [{ state: 'partial', text: 'Backoff' }],
        );
        expect(pullRequestsIn(runs, 'gaps_open').total).toBe(1);
        expect(summarizeStatus(runs).stats.metRate).toBe(0);
    });

    it('is met once a reviewer waives the open requirement', () => {
        const waived = partialPass({
            tasks: [
                task([
                    requirement({ state: 'met' }),
                    requirement({ state: 'partial', accepted }),
                ]),
            ],
        });

        expect(pullRequestView({ latest: waived, checks: 1 })?.status).toBe(
            'met',
        );
        expect(pullRequestsIn([waived], 'met').total).toBe(1);
        expect(pullRequestsIn([waived], 'gaps_open').total).toBe(0);
    });
});

describe('a pass with a task Kody did not check (QA retest of #2747)', () => {
    const judged = (over: Partial<ValidationRunRecord> = {}) =>
        run({
            pullRequestNumber: 22,
            passed: true,
            tasks: [task([requirement({ requirement: 'AC1', state: 'met' })])],
            notJudged: [
                {
                    tracker: 'GitHub',
                    id: '#15',
                    timeout: { model: 'deepseek-v4.1-flash', seconds: 300 },
                },
            ],
            ...over,
        });

    it('is not met in the Cockpit: it is in not met, naming the task not checked', () => {
        const runs = [judged()];

        expect(summarizeIntent(runs).met).toBe(0);
        expect(pullRequestsIn(runs, 'met').total).toBe(0);
        expect(pullRequestsIn(runs, 'not_met').pullRequests[0].details).toEqual(
            [{ state: 'not_checked', text: '#15' }],
        );
        expect(summarizeStatus(runs).stats.metRate).toBe(0);
    });

    it('is not met with a task too thin to check either', () => {
        const runs = [
            judged({
                notJudged: undefined,
                thinTasks: [{ tracker: 'GitHub', id: '#81', title: 'Signup' }],
            }),
        ];

        expect(pullRequestsIn(runs, 'met').total).toBe(0);
        expect(pullRequestsIn(runs, 'not_met').pullRequests[0].details).toEqual(
            [{ state: 'not_checked', text: '#81 · Signup' }],
        );
    });

    it('is met again once every task is checked', () => {
        expect(pullRequestsIn([judged({ notJudged: [] })], 'met').total).toBe(
            1,
        );
    });
});

describe('a pass with a document Kody did not read (QA retest of #2724)', () => {
    const partlyRead = run({
        pullRequestNumber: 30,
        passed: true,
        tasks: [
            {
                ...task([requirement({ requirement: 'AC1', state: 'met' })]),
                id: '#24',
                unreadDocuments: [
                    'artifact #4 qa.md (over the 3-document limit)',
                ],
            },
        ],
    });

    it('is not met in the Cockpit: it is in not met, naming the document not read', () => {
        const runs = [partlyRead];

        expect(summarizeIntent(runs).met).toBe(0);
        expect(pullRequestsIn(runs, 'met').total).toBe(0);
        expect(pullRequestsIn(runs, 'not_met').pullRequests[0].details).toEqual(
            [
                {
                    state: 'not_read',
                    text: '#24: artifact #4 qa.md (over the 3-document limit)',
                },
            ],
        );
        expect(summarizeStatus(runs).stats.metRate).toBe(0);
    });
});
