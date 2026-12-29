import {
    buildRun,
    detectAuthor,
    outcomeFromRun,
    sameResult,
    toRunTasks,
} from './run-mapping';

describe('detectAuthor', () => {
    it('names the coding agent from a Co-Authored-By trailer', () => {
        expect(
            detectAuthor(
                [
                    {
                        message:
                            'feat: x\n\nCo-Authored-By: Claude <noreply@anthropic.com>',
                        authorName: 'rafa',
                        authorEmail: 'rafa@example.com',
                    },
                ],
                'rafa',
            ),
        ).toEqual({ kind: 'agent', agent: 'Claude Code', login: 'rafa' });
    });

    it('names the agent that authored the commit', () => {
        expect(
            detectAuthor([
                { message: 'fix', authorName: 'copilot-swe-agent[bot]' },
            ]),
        ).toMatchObject({ kind: 'agent', agent: 'Copilot agent' });
    });

    it('is a person when no commit names an agent, and unknown without commits', () => {
        expect(
            detectAuthor([{ message: 'fix: y', authorName: 'nina' }]).kind,
        ).toBe('person');
        expect(detectAuthor(undefined).kind).toBe('unknown');
    });
});

describe('buildRun: a PR waiting on its tracker (UC-22)', () => {
    const skipped = {
        outcome: {
            kind: 'skipped' as const,
            reason: 'tracker_unavailable' as const,
            message: 'Linear is down',
        },
        references: [],
        attempts: [],
        trackers: ['Linear'],
    };
    const request = (door: 'auto' | 'cli') => ({
        door,
        organizationAndTeamData: { organizationId: 'org-1' },
        repository: { id: 'repo-1', name: 'notes' },
        pullRequest: { number: 47 },
        diff: '',
    });

    it('waits for a re-check from its first skip on, carried by each one that finds the tracker still down', () => {
        const first = buildRun(request('auto'), skipped as any);
        expect(first.pendingRecheck).toBe(true);
        expect(first.pendingSince).toBeInstanceOf(Date);

        const since = new Date('2026-10-21T02:00:00Z');
        expect(
            buildRun(request('auto'), skipped as any, { pendingSince: since })
                .pendingSince,
        ).toBe(since);
    });

    it('never queues a CLI check, which never comments on the PR', () => {
        const run = buildRun(request('cli'), skipped as any);
        expect(run.pendingRecheck).toBeUndefined();
        expect(run.pendingSince).toBeUndefined();
    });
});

describe('buildRun: a judge that ran out of time (#2747)', () => {
    const request = {
        door: 'auto' as const,
        organizationAndTeamData: { organizationId: 'org-1' },
        repository: { id: 'repo-1', name: 'notes' },
        pullRequest: { number: 12 },
        diff: '',
    };
    const result = (outcome: Record<string, unknown>) =>
        ({ outcome, references: [], attempts: [], trackers: [] }) as any;

    it('keeps the model and the limit, which the PR page names', () => {
        const run = buildRun(
            request,
            result({
                kind: 'skipped',
                reason: 'judge_timeout',
                message: 'timed out',
                timeout: { model: 'glm-5.3-flash', seconds: 300 },
            }),
        );

        expect(run.skipReason).toBe('judge_timeout');
        expect(run.timeout).toEqual({ model: 'glm-5.3-flash', seconds: 300 });
    });

    it('records no timeout for any other skip', () => {
        const run = buildRun(
            request,
            result({ kind: 'skipped', reason: 'judge_failed', message: 'x' }),
        );

        expect(run).not.toHaveProperty('timeout');
    });
});

describe('a task the judge returned nothing for, beside a checked one (#2747)', () => {
    const request = {
        door: 'auto' as const,
        organizationAndTeamData: { organizationId: 'org-1' },
        repository: { id: 'repo-1', name: 'notes' },
        pullRequest: { number: 12 },
        diff: '',
    };
    const timeout = { model: 'gpt-5.5', seconds: 300, overridden: false };

    it('keeps it on the run, and a run rebuilt for a re-render carries it back', () => {
        const run = buildRun(request, {
            outcome: {
                kind: 'validated',
                checks: [],
                thinTasks: [],
                passed: true,
                unseenFiles: [],
                notJudged: [
                    {
                        task: {
                            tracker: 'Linear',
                            id: 'KOD-2',
                            title: 'Refund partial orders',
                            description: 'Refund only the returned items.',
                        },
                        timeout,
                    },
                    { task: { tracker: 'Linear', id: 'KOD-3' } },
                ],
            },
            references: [],
            attempts: [],
            trackers: [],
        } as any);

        expect(run.notJudged).toEqual([
            {
                tracker: 'Linear',
                id: 'KOD-2',
                title: 'Refund partial orders',
                timeout,
            },
            { tracker: 'Linear', id: 'KOD-3' },
        ]);
        expect(outcomeFromRun([], run).notJudged).toEqual([
            {
                task: {
                    tracker: 'Linear',
                    id: 'KOD-2',
                    title: 'Refund partial orders',
                },
                timeout,
            },
            { task: { tracker: 'Linear', id: 'KOD-3' } },
        ]);
    });

    it('is a different result once that task is checked', () => {
        const run = (notJudged?: object[]) =>
            ({
                outcome: 'validated',
                passed: true,
                tasks: [],
                references: [],
                unseenFiles: [],
                ...(notJudged ? { notJudged } : {}),
            }) as any;

        expect(
            sameResult(
                run([{ tracker: 'Linear', id: 'KOD-2', timeout }]),
                run(),
            ),
        ).toBe(false);
        expect(
            sameResult(
                run([{ tracker: 'Linear', id: 'KOD-2', timeout }]),
                run([{ tracker: 'Linear', id: 'KOD-2' }]),
            ),
        ).toBe(true);
    });
});

describe('a task too thin to check, beside a checked one (#2724)', () => {
    const request = {
        door: 'auto' as const,
        organizationAndTeamData: { organizationId: 'org-1' },
        repository: { id: 'repo-1', name: 'notes' },
        pullRequest: { number: 12 },
        diff: '',
    };
    const unread = ['artifact #4 qa.md (over the 3-document limit)'];

    it('keeps it and what Kody did not read on the run, and a re-render carries them back', () => {
        const run = buildRun(request, {
            outcome: {
                kind: 'validated',
                checks: [],
                thinTasks: [
                    {
                        tracker: 'GitHub',
                        id: '#82',
                        title: 'Signup',
                        description: 'Sign up.',
                        unreadDocuments: unread,
                    },
                ],
                passed: true,
                unseenFiles: [],
            },
            references: [],
            attempts: [],
            trackers: [],
        } as any);

        const thin = {
            tracker: 'GitHub',
            id: '#82',
            title: 'Signup',
            unreadDocuments: unread,
        };
        expect(run.thinTasks).toEqual([thin]);
        expect(outcomeFromRun([], run).thinTasks).toEqual([thin]);
    });

    it('is a different result when a thin task or what it left unread changed', () => {
        const run = (thinTasks?: object[]) =>
            ({
                outcome: 'validated',
                passed: true,
                tasks: [],
                references: [],
                unseenFiles: [],
                ...(thinTasks ? { thinTasks } : {}),
            }) as any;
        const thin = { tracker: 'GitHub', id: '#82' };

        expect(sameResult(run([thin]), run())).toBe(false);
        expect(
            sameResult(
                run([thin]),
                run([{ ...thin, unreadDocuments: unread }]),
            ),
        ).toBe(false);
        expect(sameResult(run([thin]), run([{ ...thin }]))).toBe(true);
    });
});

describe('toRunTasks: documents not read (#2724)', () => {
    it('keeps them on the run, and a run rebuilt for a re-render carries them back', () => {
        const unread = ['artifact #4 qa.md (over the 3-document limit)'];
        const [task] = toRunTasks({
            outcome: {
                kind: 'validated',
                checks: [
                    {
                        task: {
                            tracker: 'GitHub',
                            id: '#81',
                            description: '',
                            unreadDocuments: unread,
                        },
                        verdict: {
                            needsMoreInfo: false,
                            summary: '',
                            requirements: [],
                            outOfScope: [],
                        },
                        passed: true,
                        readAt: '2026-12-04T20:00:00.000Z',
                    },
                ],
                thinTasks: [],
                passed: true,
                unseenFiles: [],
            },
            references: [],
            attempts: [],
            trackers: [],
        } as any);

        expect(task.unreadDocuments).toEqual(unread);
        expect(outcomeFromRun([task]).checks[0].task.unreadDocuments).toEqual(
            unread,
        );
    });
});

describe('sameResult: documents left unread (#2724)', () => {
    const runWith = (unreadDocuments?: string[]) =>
        ({
            outcome: 'validated',
            passed: true,
            headSha: 'abc',
            tasks: [
                {
                    tracker: 'GitHub',
                    id: '#81',
                    readAt: '2026-12-04T20:00:00.000Z',
                    passed: true,
                    requirements: [],
                    outOfScope: [],
                    ...(unreadDocuments ? { unreadDocuments } : {}),
                },
            ],
            references: [],
            unseenFiles: [],
        }) as any;

    it('is a different result when what was left unread changed', () => {
        expect(
            sameResult(
                runWith(['artifact #4 qa.md (over the 3-document limit)']),
                runWith(),
            ),
        ).toBe(false);
    });

    it('is the same result when the same documents were left unread', () => {
        const unread = ['artifact #4 qa.md (over the 3-document limit)'];
        expect(sameResult(runWith(unread), runWith([...unread]))).toBe(true);
    });
});

describe('sameResult (#2423)', () => {
    const run = (
        over: Record<string, unknown> = {},
        task: Record<string, unknown> = {},
    ) =>
        ({
            outcome: 'validated',
            passed: false,
            unseenFiles: [],
            tasks: [
                {
                    tracker: 'Linear',
                    id: 'SAA-96',
                    passed: false,
                    readAt: '2026-10-05T12:00:00.000Z',
                    textHash: 'same-task-text',
                    requirements: [
                        {
                            requirement:
                                'The order persists after a page reload',
                            state: 'missing',
                            evidence: [],
                            confidence: 'high',
                        },
                    ],
                    outOfScope: [],
                    ...task,
                },
            ],
            ...over,
        }) as any;

    it('reads a new push with the same verdict, in other words, as the same result', () => {
        const reworded = run(
            { headSha: 'b'.repeat(40) },
            {
                requirements: [
                    {
                        requirement: 'The order persists after the page reload',
                        state: 'missing',
                        evidence: [],
                        confidence: 'high',
                    },
                ],
            },
        );
        expect(sameResult(run({ headSha: 'a'.repeat(40) }), reworded)).toBe(
            true,
        );
    });

    it('reads a change of scope or of the files the judge could not see as a change', () => {
        expect(sameResult(run(), run({}, { scopeMismatch: true }))).toBe(false);
        expect(sameResult(run(), run({ unseenFiles: ['icons/a.svg'] }))).toBe(
            false,
        );
    });

    it('reads AC01 fixed while AC02 broke as a change, though the states add up the same', () => {
        const req = (requirement: string, source: string, state: string) => ({
            requirement,
            source,
            state,
            evidence: [],
            confidence: 'high',
        });
        const before = run(
            {},
            {
                requirements: [
                    req('Refunds are logged', 'AC01', 'missing'),
                    req('Refunds notify the buyer', 'AC02', 'met'),
                ],
            },
        );
        const after = run(
            {},
            {
                requirements: [
                    req('Refunds are logged', 'AC01', 'met'),
                    req('Refunds notify the buyer', 'AC02', 'missing'),
                ],
            },
        );
        expect(sameResult(before, after)).toBe(false);
    });

    it('reads a different out-of-scope change as a change', () => {
        const change = (text: string) =>
            run({}, { outOfScope: [{ change: text, evidence: [] }] });
        expect(
            sameResult(
                change('Added a Redis cache to refunds'),
                change('Removed the audit log on refunds'),
            ),
        ).toBe(false);
    });

    // QA of #2681: two runs on the same commit, the same 4 out-of-scope
    // changes on the same files, only the model's wording differed, and the
    // reply said "the result changed".
    it('reads the same out-of-scope changes in other words, on the same files and commit, as the same result', () => {
        const at = (...files: string[]) => files.map((file) => ({ file }));
        const before = run(
            { headSha: 'b930556' },
            {
                outOfScope: [
                    {
                        change: 'Adds a Redis cache in front of refunds',
                        evidence: at('src/refunds/cache.ts'),
                    },
                    {
                        change: 'Renames the audit helper',
                        evidence: at('src/audit/log.ts', 'src/audit/index.ts'),
                    },
                ],
            },
        );
        const reworded = run(
            { headSha: 'b930556' },
            {
                outOfScope: [
                    {
                        change: 'Caches refund lookups in Redis',
                        evidence: at('src/refunds/cache.ts'),
                    },
                    {
                        change: 'The audit helper was renamed',
                        evidence: at('src/audit/index.ts', 'src/audit/log.ts'),
                    },
                ],
            },
        );
        expect(sameResult(before, reworded)).toBe(true);
        // After a push the wording alone can't tell a reworded change from a
        // different one: it is a change, as before #2788.
        expect(sameResult(before, { ...reworded, headSha: 'c0ffee1' })).toBe(
            false,
        );
    });

    it('reads a run stored without an out-of-scope list as having none', () => {
        expect(sameResult(run({}, { outOfScope: undefined }), run())).toBe(
            true,
        );
        expect(sameResult(run(), run({}, { outOfScope: undefined }))).toBe(
            true,
        );
    });

    it('reads an out-of-scope change dropped, or accepted since, as a change', () => {
        const cache = {
            change: 'Adds a Redis cache',
            evidence: [{ file: 'src/refunds/cache.ts' }],
        };
        const log = {
            change: 'Adds a debug log',
            evidence: [{ file: 'src/refunds/log.ts' }],
        };
        expect(
            sameResult(
                run({}, { outOfScope: [cache, log] }),
                run({}, { outOfScope: [cache] }),
            ),
        ).toBe(false);
        expect(
            sameResult(
                run({}, { outOfScope: [cache] }),
                run(
                    {},
                    {
                        outOfScope: [
                            {
                                ...cache,
                                change: 'Caches refunds in Redis',
                                accepted: { by: 'nina', at: '2026-10-05' },
                            },
                        ],
                    },
                ),
            ),
        ).toBe(false);
    });

    it('reads a different out-of-scope change on the same file as a change', () => {
        const on = (change: string) =>
            run(
                {},
                {
                    outOfScope: [
                        {
                            change,
                            evidence: [{ file: 'src/refunds/cache.ts' }],
                        },
                    ],
                },
            );
        expect(
            sameResult(
                on('Adds a Redis cache in front of refunds'),
                on('Deletes the admin check before a refund is issued'),
            ),
        ).toBe(false);
    });

    // #2788 review: after a push, a different change in the same file is
    // worded much like the last one; the reply must not say "same result".
    it('reads a different change in the same file after a push as a change', () => {
        const on = (change: string, headSha: string) =>
            run(
                { headSha },
                {
                    outOfScope: [
                        {
                            change,
                            evidence: [{ file: 'src/signup/signup.ts' }],
                        },
                    ],
                },
            );
        expect(
            sameResult(
                on(
                    'Adds email format validation in signup.ts, which the task does not ask for',
                    'b930556',
                ),
                on(
                    'Adds phone number validation in signup.ts, which the task does not ask for',
                    'c0ffee1',
                ),
            ),
        ).toBe(false);
    });

    it('reads an out-of-scope change on another file as a change, in any words', () => {
        const on = (change: string, file: string) =>
            run({}, { outOfScope: [{ change, evidence: [{ file }] }] });
        expect(
            sameResult(
                on('Adds a Redis cache', 'src/refunds/cache.ts'),
                on('Adds a Redis cache', 'src/orders/cache.ts'),
            ),
        ).toBe(true);
        expect(
            sameResult(
                on('Adds a Redis cache', 'src/refunds/cache.ts'),
                on('Caches refunds in Redis', 'src/orders/cache.ts'),
            ),
        ).toBe(false);
    });

    // QA of #2788 (live, GitLab !27): two re-checks on an untouched head, the
    // same states, and only an "AC1:" label added or dropped by the judge.
    it('reads the same criteria with or without labels as the same result', () => {
        const req = (requirement: string, state: string) => ({
            requirement,
            state,
            evidence: [],
            confidence: 'high',
        });
        const states = ['met', 'met', 'partial'];
        const texts = [
            'Shows the enrollment fee',
            'Applies the sibling discount',
            'Rounds the total to two decimals',
        ];
        const withLabels = run(
            { headSha: '7a95c01' },
            {
                requirements: texts.map((t, i) =>
                    req(`AC${i + 1}: ${t}`, states[i]),
                ),
            },
        );
        const without = run(
            { headSha: '7a95c01' },
            { requirements: texts.map((t, i) => req(t, states[i])) },
        );
        expect(sameResult(without, withLabels)).toBe(true);
        expect(sameResult(withLabels, without)).toBe(true);
        const broke = run(
            { headSha: '7a95c01' },
            {
                requirements: texts.map((t, i) =>
                    req(`AC${i + 1}: ${t}`, i === 0 ? 'missing' : states[i]),
                ),
            },
        );
        expect(sameResult(without, broke)).toBe(false);
    });

    // QA of #2804: the same, with zero-padded labels ("RF001:", "REQ-001:").
    it.each(['RF001:', 'REQ-001:', 'AC-001:', 'RNF003 -'])(
        'reads the same criteria with or without %s labels as the same result',
        (label) => {
            const req = (requirement: string) => ({
                requirement,
                state: 'partial',
                evidence: [],
                confidence: 'high',
            });
            const text =
                'the guardian receives an email that names the late fee and the new invoice total';
            const labelled = run(
                { headSha: '7a95c01' },
                { requirements: [req(`${label} ${text}`)] },
            );
            const plain = run(
                { headSha: '7a95c01' },
                { requirements: [req(text)] },
            );
            expect(sameResult(labelled, plain)).toBe(true);
            expect(sameResult(plain, labelled)).toBe(true);
        },
    );

    // QA of #2788 (stored #36 runs): on one head, the judge split one change
    // into one per file, 3 changes became 4, and the comment listed the same files.
    describe('an out-of-scope change split or merged by file', () => {
        const at = (...files: string[]) => files.map((file) => ({ file }));
        const others = [
            { change: 'Adds a Redis cache', evidence: at('src/cache.ts') },
            {
                change: 'Renames the audit helper',
                evidence: at('src/audit.ts'),
            },
        ];
        const whole = {
            change: 'Adds a minified students fixture and a loader for it',
            evidence: at(
                'fixtures/students.min.json',
                'src/enrollment/students-fixture.ts',
            ),
        };
        const split = [
            {
                change: 'Adds a minified students fixture',
                evidence: at('fixtures/students.min.json'),
            },
            {
                change: 'Adds a students fixture loader',
                evidence: at('src/enrollment/students-fixture.ts'),
            },
        ];
        const on = (outOfScope: unknown[], headSha = '3f1c2aa') =>
            run({ headSha }, { outOfScope });

        it('is the same result on the same commit, either way', () => {
            expect(
                sameResult(on([...others, whole]), on([...others, ...split])),
            ).toBe(true);
            expect(
                sameResult(on([...others, ...split]), on([...others, whole])),
            ).toBe(true);
        });

        it('is a change after a push', () => {
            expect(
                sameResult(
                    on([...others, whole]),
                    on([...others, ...split], 'c0ffee1'),
                ),
            ).toBe(false);
        });

        // QA of #2804 (harness A2): one part keeps the whole's exact text.
        // Matched by that text, the whole was taken and the other part was
        // left over, so a clean split or merge read as a change.
        describe('when a part keeps the exact text of the whole', () => {
            const kept = { ...split[0], change: whole.change };
            const loader = split[1];

            it('is the same result on the same commit, either way', () => {
                expect(sameResult(on([whole]), on([kept, loader]))).toBe(true);
                expect(sameResult(on([kept, loader]), on([whole]))).toBe(true);
            });

            it('is a change after a push', () => {
                expect(
                    sameResult(on([whole]), on([kept, loader], 'c0ffee1')),
                ).toBe(false);
            });

            it('is still the same when the judge cites one more file of the same change', () => {
                expect(sameResult(on([kept]), on([whole]))).toBe(true);
            });

            it('is a change when another change also needs the whole', () => {
                // The same text on a new file, besides a clean split: the
                // whole is accounted for by the split, so the text match
                // can't count it twice.
                const elsewhere = {
                    change: whole.change,
                    evidence: at('fixtures/students.min.json', 'src/new.ts'),
                };
                expect(
                    sameResult(
                        on([whole]),
                        on([
                            elsewhere,
                            { ...split[0], change: 'Adds a JSON fixture' },
                            loader,
                        ]),
                    ),
                ).toBe(false);
            });
        });

        it('is a change when a part lost or gained an acceptance', () => {
            const accepted = { by: 'nina', at: '2026-10-05' };
            expect(
                sameResult(
                    on([{ ...whole, accepted }]),
                    on([{ ...split[0], accepted }, split[1]]),
                ),
            ).toBe(false);
            expect(
                sameResult(
                    on([{ ...whole, accepted }]),
                    on(split.map((p) => ({ ...p, accepted }))),
                ),
            ).toBe(true);
        });

        it('is a change when merged parts had different acceptances', () => {
            const accepted = { by: 'nina', at: '2026-10-05' };
            expect(
                sameResult(
                    on([{ ...split[0], accepted }, split[1]]),
                    on([whole]),
                ),
            ).toBe(false);
        });

        // #2819 review: the judge moved a file from one change to another
        // and kept both texts. Each change is still the one with its text.
        it('is the same result when the judge only moves a file between two changes', () => {
            const accepted = { by: 'nina', at: '2026-10-05' };
            const fixture = {
                change: 'Adds a students fixture and its loader',
                evidence: at(
                    'fixtures/students.json',
                    'src/students-loader.ts',
                    'src/app.module.ts',
                ),
                accepted,
            };
            const register = {
                change: 'Registers StudentsModule in AppModule',
                evidence: at('src/app.module.ts'),
            };
            const moved = [
                {
                    ...register,
                    evidence: at('src/app.module.ts', 'src/students-loader.ts'),
                },
                { ...fixture, evidence: at('fixtures/students.json') },
            ];
            expect(sameResult(on([fixture, register]), on(moved))).toBe(true);
            expect(sameResult(on(moved), on([fixture, register]))).toBe(true);
        });

        // Not a regrouping: the judge dropped a change whose file another
        // change also cites, so the comment lists one change fewer.
        it('is a change when a change is dropped on a file another one cites', () => {
            const cache = { change: 'Adds a cache', evidence: at('a.ts') };
            const rename = {
                change: 'Renames the helper',
                evidence: at('a.ts', 'b.ts'),
            };
            expect(sameResult(on([cache, rename]), on([rename]))).toBe(false);
            expect(sameResult(on([rename]), on([cache, rename]))).toBe(false);
        });

        // #2804 review: the split parts and a change on all three files would
        // otherwise account for both earlier changes, one bullet more.
        it('is a change when a split comes with a change on the whole and more', () => {
            const audit = { change: 'Adds an audit log', evidence: at('c.ts') };
            const all = {
                change: 'Reworks the students module',
                evidence: at(
                    'fixtures/students.min.json',
                    'src/enrollment/students-fixture.ts',
                    'c.ts',
                ),
            };
            expect(sameResult(on([whole, audit]), on([...split, all]))).toBe(
                false,
            );
            expect(sameResult(on([...split, all]), on([whole, audit]))).toBe(
                false,
            );
        });
    });

    it('reads a skip about another task as a change', () => {
        const missing = (id: string) =>
            ({
                outcome: 'task_missing',
                tasks: [],
                unseenFiles: [],
                attempts: [
                    { reference: id, tracker: 'Jira', status: 'not_found' },
                ],
            }) as any;
        expect(sameResult(missing('PAY-12'), missing('PAY-21'))).toBe(false);
        expect(sameResult(missing('PAY-12'), missing('PAY-12'))).toBe(true);
    });

    it('reads an acceptance given by someone else, or moved elsewhere, as a change', () => {
        const accepted = (acceptance?: Record<string, unknown>) =>
            run(
                {},
                {
                    requirements: [
                        {
                            requirement: 'Refunds are logged',
                            state: 'missing',
                            evidence: [],
                            confidence: 'high',
                            ...(acceptance ? { accepted: acceptance } : {}),
                        },
                    ],
                },
            );
        const by = (who: string, movedTo?: string, at = '2026-11-01') => ({
            by: who,
            at,
            ...(movedTo ? { movedTo } : {}),
        });
        expect(
            sameResult(
                accepted(by('ana')),
                accepted(by('ana', undefined, '2026-11-02')),
            ),
        ).toBe(true);
        expect(sameResult(accepted(by('ana')), accepted(by('rui')))).toBe(
            false,
        );
        expect(
            sameResult(accepted(by('ana')), accepted(by('ana', 'PAY-30'))),
        ).toBe(false);
        expect(sameResult(accepted(), accepted(by('ana')))).toBe(false);
    });

    it('reads a mention the run never looked up as no change', () => {
        const looked = (references: string[]) =>
            ({
                ...run(),
                attempts: [
                    { reference: 'PAY-123', tracker: 'Jira', status: 'found' },
                ],
                references: references.map((id) => ({
                    kind: 'key',
                    id,
                    raw: id,
                    source: 'body',
                    intent: 'mentions',
                })),
            }) as any;
        expect(
            sameResult(looked(['PAY-123']), looked(['PAY-123', 'SHA-256'])),
        ).toBe(true);
    });

    it('reads two tasks no tracker could read as different, though nothing was looked up', () => {
        const unreadable = (id: string, withAttempts = true) =>
            ({
                outcome: 'skipped',
                skipReason: 'no_capable_tracker',
                tasks: [],
                unseenFiles: [],
                ...(withAttempts ? { attempts: [] } : {}),
                references: [
                    {
                        kind: 'work_item',
                        id,
                        raw: `AB#${id}`,
                        source: 'title',
                        intent: 'closes',
                    },
                ],
            }) as any;
        expect(sameResult(unreadable('8'), unreadable('9'))).toBe(false);
        expect(sameResult(unreadable('8'), unreadable('8'))).toBe(true);
        // A stored run without lookups compares by what it names.
        expect(sameResult(unreadable('8', false), unreadable('9'))).toBe(false);
    });

    it('reads a task too thin as the same when only an unrelated mention was added', () => {
        const thin = (mentions: string[]) =>
            ({
                outcome: 'task_too_thin',
                tasks: [],
                unseenFiles: [],
                attempts: [
                    { reference: 'PAY-1', tracker: 'Jira', status: 'found' },
                ],
                references: mentions.map((id) => ({
                    kind: 'key',
                    id,
                    raw: id,
                    source: 'body',
                    intent: 'mentions',
                })),
            }) as any;
        expect(sameResult(thin(['PAY-1']), thin(['PAY-1', 'SHA-256']))).toBe(
            true,
        );
    });
});

describe('detectAuthor · an agent that leaves no trailer', () => {
    const person = [{ message: 'feat: export', authorName: 'dana' }];

    it('names Claude Code from the line it adds to the PR description', () => {
        expect(
            detectAuthor(person, 'dana', {
                body: 'Adds the export.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)',
            }),
        ).toMatchObject({ kind: 'agent', agent: 'Claude Code' });
    });

    it("names the agent from its branch prefix, as Codex's and Cursor's are", () => {
        expect(
            detectAuthor(person, 'dana', { headRef: 'codex/export-csv' }),
        ).toMatchObject({ kind: 'agent', agent: 'Codex' });
        expect(
            detectAuthor(person, 'dana', { headRef: 'cursor/fix-header-1a2b' }),
        ).toMatchObject({ kind: 'agent', agent: 'Cursor' });
    });

    it('keeps a person who only mentions an agent in the description', () => {
        expect(
            detectAuthor(person, 'dana', {
                body: 'Fixes the Claude provider timeout.',
                headRef: 'fix/claude-timeout',
            }),
        ).toMatchObject({ kind: 'person' });
    });
});
