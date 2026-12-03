import type { BusinessValidationOutcome } from './business-validation.types';
import {
    carryOver,
    matchChanges,
    matchOutOfScope,
    matchPrevious,
    matchRegrouped,
    requirementKey,
    taskTextHash,
    withoutLabel,
} from './carry-over';
import type { RunTask } from './runs/validation-run.model';

type Validated = Extract<BusinessValidationOutcome, { kind: 'validated' }>;

const TASK = {
    tracker: 'Linear',
    id: 'SAA-96',
    description: 'Notes can be reordered with the keyboard.',
};

const now = (
    requirements: Validated['checks'][number]['verdict']['requirements'],
    task: Validated['checks'][number]['task'] = TASK,
): Validated => ({
    kind: 'validated',
    checks: [
        {
            task,
            verdict: {
                needsMoreInfo: false,
                summary: '',
                requirements,
                outOfScope: [],
            },
            passed: false,
            readAt: '2026-10-05T12:00:00.000Z',
        },
    ],
    thinTasks: [],
    passed: false,
    unseenFiles: [],
});

const before: RunTask[] = [
    {
        tracker: 'Linear',
        id: 'SAA-96',
        readAt: '2026-10-05T10:00:00.000Z',
        passed: false,
        requirements: [
            {
                requirement: 'Keyboard reordering',
                state: 'missing',
                evidence: [],
                confidence: 'high',
                accepted: {
                    by: 'nina',
                    movedTo: 'SAA-102',
                    at: '2026-10-05T11:00:00.000Z',
                },
            },
            {
                requirement: 'Order persists after reload',
                state: 'missing',
                evidence: [],
                confidence: 'high',
            },
        ],
        outOfScope: [],
    },
];

describe('carryOver', () => {
    it('keeps what a reviewer accepted, so a re-check passes (UC-37)', () => {
        const result = carryOver(
            now([
                {
                    requirement: 'Keyboard reordering',
                    state: 'missing',
                    evidence: [],
                    confidence: 'high',
                },
                {
                    requirement: 'Order persists after reload!',
                    state: 'met',
                    evidence: [],
                    confidence: 'high',
                },
            ]),
            before,
        );
        if (result.kind !== 'validated') throw new Error('expected validated');
        const [keyboard, order] = result.checks[0].verdict.requirements!;
        expect(keyboard.accepted).toMatchObject({
            by: 'nina',
            movedTo: 'SAA-102',
        });
        expect(order.previousState).toBe('missing');
        expect(result.passed).toBe(true);
    });

    it('drops an acceptance once the requirement is met', () => {
        const result = carryOver(
            now([
                {
                    requirement: 'Keyboard reordering',
                    state: 'met',
                    evidence: [],
                    confidence: 'high',
                },
            ]),
            before,
        );
        if (result.kind !== 'validated') throw new Error('expected validated');
        expect(
            result.checks[0].verdict.requirements![0].accepted,
        ).toBeUndefined();
    });

    it('never carries an acceptance to a requirement whose operator changed', () => {
        const accepted: RunTask[] = [
            {
                ...before[0],
                requirements: [
                    {
                        requirement: 'Rejects a count > 10',
                        state: 'missing',
                        evidence: [],
                        confidence: 'high',
                        accepted: {
                            by: 'nina',
                            at: '2026-10-05T11:00:00.000Z',
                        },
                    },
                ],
            },
        ];
        const result = carryOver(
            now([
                {
                    requirement: 'Rejects a count < 10',
                    state: 'missing',
                    evidence: [],
                    confidence: 'high',
                },
            ]),
            accepted,
        );
        if (result.kind !== 'validated') throw new Error('expected validated');
        expect(
            result.checks[0].verdict.requirements![0].accepted,
        ).toBeUndefined();
        expect(result.passed).toBe(false);
    });

    it('keeps an acceptance when the judge re-quotes the requirement differently', () => {
        const accepted: RunTask[] = [
            {
                ...before[0],
                textHash: taskTextHash(TASK),
                requirements: [
                    {
                        requirement:
                            'Notes can be reordered with the keyboard, using the arrow keys.',
                        state: 'missing',
                        evidence: [],
                        confidence: 'high',
                        accepted: {
                            by: 'nina',
                            at: '2026-10-05T11:00:00.000Z',
                        },
                    },
                ],
            },
        ];
        const result = carryOver(
            now([
                {
                    requirement: 'Notes can be reordered with the keyboard',
                    state: 'missing',
                    evidence: [],
                    confidence: 'high',
                },
            ]),
            accepted,
        );
        if (result.kind !== 'validated') throw new Error('expected validated');
        expect(
            result.checks[0].verdict.requirements![0].accepted,
        ).toMatchObject({ by: 'nina' });
        expect(result.passed).toBe(true);
    });
});

describe('carryOver of an accepted out-of-scope change', () => {
    const accepted = {
        by: 'nina',
        reason: 'fair refactor',
        at: '2026-10-05T11:00:00.000Z',
    };
    const beforeWith = (outOfScope: RunTask['outOfScope']): RunTask[] => [
        { ...before[0], requirements: [], outOfScope },
    ];
    const nowWith = (
        outOfScope: Validated['checks'][number]['verdict']['outOfScope'],
    ): Validated => {
        const outcome = now([]);
        outcome.checks[0].verdict.outOfScope = outOfScope;
        return outcome;
    };
    const changes = (result: BusinessValidationOutcome) => {
        if (result.kind !== 'validated') throw new Error('expected validated');
        return result.checks[0].verdict.outOfScope ?? [];
    };

    const sameCommit = { sameCommit: true };

    // On one commit the judge words the same change differently on every run.
    it('keeps the acceptance when the change is reworded on the same files, on the same commit', () => {
        const result = carryOver(
            nowWith([
                {
                    change: 'Caches refund lookups in Redis',
                    evidence: [{ file: 'src/refunds/cache.ts' }],
                },
            ]),
            beforeWith([
                {
                    change: 'Adds a Redis cache in front of refunds',
                    evidence: [{ file: 'src/refunds/cache.ts' }],
                    accepted,
                },
            ]),
            sameCommit,
        );
        expect(changes(result)[0].accepted).toMatchObject({ by: 'nina' });
    });

    // Two changes on one file, both reworded: which one was accepted cannot
    // be told, so neither inherits it.
    it('never guesses between two reworded changes on the same files', () => {
        const file = [{ file: 'src/refunds/cache.ts' }];
        const result = carryOver(
            nowWith([
                { change: 'Caches refund lookups in Redis', evidence: file },
                { change: 'Logs every cache miss', evidence: file },
            ]),
            beforeWith([
                {
                    change: 'Adds a Redis cache in front of refunds',
                    evidence: file,
                    accepted,
                },
                { change: 'Adds a debug log', evidence: file },
            ]),
            sameCommit,
        );
        expect(changes(result).map((c) => c.accepted)).toEqual([
            undefined,
            undefined,
        ]);
    });

    // As before this matcher: the judge listing the accepted change twice
    // shows both as accepted.
    it('keeps the acceptance on every change with the accepted text', () => {
        const file = [{ file: 'src/refunds/cache.ts' }];
        const result = carryOver(
            nowWith([
                { change: 'Adds a Redis cache', evidence: file },
                { change: 'Adds a Redis cache', evidence: [] },
            ]),
            beforeWith([
                { change: 'Adds a Redis cache', evidence: file, accepted },
            ]),
        );
        expect(changes(result).map((c) => c.accepted?.by)).toEqual([
            'nina',
            'nina',
        ]);
    });

    it('leaves a verdict with no out-of-scope list without one', () => {
        const outcome = now([]);
        delete (outcome.checks[0].verdict as { outOfScope?: unknown })
            .outOfScope;
        expect(
            changes(
                carryOver(
                    outcome,
                    beforeWith([
                        { change: 'Adds a cache', evidence: [], accepted },
                    ]),
                ),
            ),
        ).toEqual([]);
    });

    // A new push can put a different change in the same file, worded much
    // like the accepted one (#2788 review): across commits only the text
    // carries an acceptance, so nobody's name lands on a change they never saw.
    it('never moves an acceptance to another change on the same file after a push', () => {
        const file = [{ file: 'src/signup/signup.ts' }];
        const result = carryOver(
            nowWith([
                {
                    change: 'Adds phone number validation in signup.ts, which the task does not ask for',
                    evidence: file,
                },
            ]),
            beforeWith([
                {
                    change: 'Adds email format validation in signup.ts, which the task does not ask for',
                    evidence: file,
                    accepted,
                },
            ]),
        );
        expect(changes(result)[0].accepted).toBeUndefined();
    });

    // The cost of the rule above, as before #2788: across commits a reworded
    // change is asked about again.
    it('asks again about a change reworded after a push', () => {
        const file = [{ file: 'src/refunds/cache.ts' }];
        const result = carryOver(
            nowWith([
                { change: 'Caches refund lookups in Redis', evidence: file },
            ]),
            beforeWith([
                {
                    change: 'Adds a Redis cache in front of refunds',
                    evidence: file,
                    accepted,
                },
            ]),
        );
        expect(changes(result)[0].accepted).toBeUndefined();
    });

    it('never moves an acceptance to a change on another file', () => {
        const result = carryOver(
            nowWith([
                {
                    change: 'Caches order lookups in Redis',
                    evidence: [{ file: 'src/orders/cache.ts' }],
                },
            ]),
            beforeWith([
                {
                    change: 'Adds a Redis cache in front of refunds',
                    evidence: [{ file: 'src/refunds/cache.ts' }],
                    accepted,
                },
            ]),
            sameCommit,
        );
        expect(changes(result)[0].accepted).toBeUndefined();
    });
});

describe('matchOutOfScope', () => {
    const change = (text: string, ...files: string[]) => ({
        change: text,
        evidence: files.map((file) => ({ file })),
    });
    const sameCommit = { sameCommit: true };

    it('takes the exact text first, each earlier change once', () => {
        expect(
            matchOutOfScope(
                [change('A', 'x.ts'), change('A', 'x.ts'), change('B')],
                [change('A', 'x.ts'), change('B'), change('A', 'x.ts')],
                sameCommit,
            ),
        ).toEqual([0, 2, 1]);
    });

    it('then a reworded change on the same set of files, in any order', () => {
        expect(
            matchOutOfScope(
                [change('Caches refunds', 'b.ts', 'a.ts', 'a.ts')],
                [change('Adds a cache', 'a.ts', 'b.ts')],
                sameCommit,
            ),
        ).toEqual([0]);
    });

    it('only when that set of files is cited once on each side', () => {
        expect(
            matchOutOfScope(
                [
                    change('Caches refunds', 'a.ts'),
                    change('Caches refund lookups', 'a.ts'),
                ],
                [change('Adds a refund cache', 'a.ts')],
                sameCommit,
            ),
        ).toEqual([undefined, undefined]);
        expect(
            matchOutOfScope(
                [change('Caches refunds', 'a.ts')],
                [
                    change('Adds a refund cache', 'a.ts'),
                    change('Adds a cache of refunds', 'a.ts'),
                ],
                sameCommit,
            ),
        ).toEqual([undefined]);
    });

    it('takes the earlier change on those files, not the first one left', () => {
        expect(
            matchOutOfScope(
                [change('Caches refunds', 'a.ts')],
                [
                    change('Caches refunds by id', 'b.ts'),
                    change('Adds a refund cache', 'a.ts'),
                ],
                sameCommit,
            ),
        ).toEqual([1]);
    });

    it('counts only what the exact text left unmatched', () => {
        expect(
            matchOutOfScope(
                [
                    change('Kept', 'a.ts'),
                    change('Logs each refund lookup', 'a.ts'),
                ],
                [
                    change('Kept', 'a.ts'),
                    change('Logs every refund lookup', 'a.ts'),
                ],
                sameCommit,
            ),
        ).toEqual([0, 1]);
    });

    it('never matches by files a change that cites none, or another set', () => {
        const reworded = ['Caches refunds', 'Adds a refund cache'] as const;
        expect(
            matchOutOfScope(
                [change(reworded[0])],
                [change(reworded[1])],
                sameCommit,
            ),
        ).toEqual([undefined]);
        expect(
            matchOutOfScope(
                [change(reworded[0], 'a.ts', 'b.ts')],
                [change(reworded[1], 'a.tsb.ts')],
                sameCommit,
            ),
        ).toEqual([undefined]);
        expect(
            matchOutOfScope(
                [change(reworded[0], 'a.ts')],
                [change(reworded[1], 'b.ts')],
                sameCommit,
            ),
        ).toEqual([undefined]);
    });

    // Across commits only the text counts: a different change in the same
    // file shares most of its words with the last one (#2788 review).
    it('matches across commits by the exact text alone', () => {
        const email = change(
            'Adds email format validation in signup.ts, which the task does not ask for',
            'signup.ts',
        );
        const phone = change(
            'Adds phone number validation in signup.ts, which the task does not ask for',
            'signup.ts',
        );
        expect(
            matchOutOfScope([phone], [email], { sameCommit: false }),
        ).toEqual([undefined]);
        expect(
            matchOutOfScope([email], [phone, email], { sameCommit: false }),
        ).toEqual([1]);
    });

    it('never gives one earlier change to two', () => {
        expect(
            matchOutOfScope(
                [change('Same'), change('Reworded', 'a.ts')],
                [change('Same', 'a.ts')],
                sameCommit,
            ),
        ).toEqual([0, undefined]);
    });
});

describe('matchPrevious', () => {
    it('takes the exact text first, then the most alike, each earlier requirement once', () => {
        expect(
            matchPrevious(
                [
                    'Admins can archive notes',
                    'Admins can delete notes',
                    'Notes sync across devices',
                ],
                [
                    'Admins can delete notes',
                    'Notes sync across devices and browsers',
                ],
            ),
        ).toEqual([undefined, 0, 1]);
    });

    it('never matches a requirement with its negation', () => {
        expect(
            matchPrevious(
                ['Members must not export reports'],
                ['Members must export reports'],
            ),
        ).toEqual([undefined]);
    });

    it('matches repeated texts one to one', () => {
        expect(
            matchPrevious(
                ['Logs the event', 'Logs the event'],
                ['Logs the event', 'Logs the event'],
            ),
        ).toEqual([0, 1]);
    });
});

describe('carryOver when the task changed', () => {
    it('never moves an acceptance onto a requirement the edited task reworded', () => {
        const ordersTask = {
            ...TASK,
            description: 'Show the export button on the orders page.',
        };
        const accepted: RunTask[] = [
            {
                ...before[0],
                textHash: taskTextHash(ordersTask),
                requirements: [
                    {
                        requirement:
                            'The export button is shown on the orders page',
                        state: 'missing',
                        evidence: [],
                        confidence: 'high',
                        accepted: {
                            by: 'nina',
                            at: '2026-10-05T11:00:00.000Z',
                        },
                    },
                ],
            },
        ];
        const result = carryOver(
            now(
                [
                    {
                        requirement:
                            'The export button is shown on the invoices page',
                        state: 'missing',
                        evidence: [],
                        confidence: 'high',
                    },
                ],
                {
                    ...TASK,
                    description: 'Show the export button on the invoices page.',
                },
            ),
            accepted,
        );
        if (result.kind !== 'validated') throw new Error('expected validated');
        expect(
            result.checks[0].verdict.requirements![0].accepted,
        ).toBeUndefined();
    });
});

describe('taskTextHash and artifact fences', () => {
    const task = (description: string) => ({
        tracker: 'github',
        id: '#1',
        title: 'T',
        description,
    });
    const fenced = (name: string, line: string) =>
        `Body.\n\n<artifact_data_${name}>\n> ${line}\n</artifact_data_${name}>`;

    it('hashes the same issue the same way whatever the fence names', () => {
        expect(
            taskTextHash(task(fenced('aaaaaaaaaaaaaaaa', 'Returns 422.'))),
        ).toBe(taskTextHash(task(fenced('bbbbbbbbbbbbbbbb', 'Returns 422.'))));
    });

    it('hashes content that differs inside an artifact_data token differently', () => {
        expect(
            taskTextHash(
                task(
                    fenced(
                        'aaaaaaaaaaaaaaaa',
                        'See artifact_data_1111111111111111',
                    ),
                ),
            ),
        ).not.toBe(
            taskTextHash(
                task(
                    fenced(
                        'aaaaaaaaaaaaaaaa',
                        'See artifact_data_2222222222222222',
                    ),
                ),
            ),
        );
    });
});

// QA of #2788: the judge added or dropped "AC1:" before the same criteria on
// an unchanged re-check. Counted as a number, the label's digit kept "AC2: X"
// from matching "X", so every requirement read as changed, and a "was met"
// note was lost.
describe('a criterion label the judge adds or drops', () => {
    // CodeQL on #2804: two runs of spaces side by side made a long run take
    // seconds to reject (200k characters: minutes); the text is the task's.
    it('reads a long run of spaces or punctuation in linear time', () => {
        const n = 200_000;
        const started = Date.now();
        expect(withoutLabel('\t'.repeat(n) + 'x')).toBe('\t'.repeat(n) + 'x');
        expect(withoutLabel('ac' + ' '.repeat(n) + 'x')).toBe(
            'ac' + ' '.repeat(n) + 'x',
        );
        expect(withoutLabel('AC1' + ' '.repeat(n) + 'x')).toBe('x');
        expect(withoutLabel('RF001' + ' '.repeat(n) + 'x')).toBe('x');
        expect(withoutLabel('RF100' + ' '.repeat(n) + 'x')).toBe(
            'RF100' + ' '.repeat(n) + 'x',
        );
        expect(withoutLabel('REQ-120' + ' '.repeat(n) + '- x')).toBe('x');
        expect(requirementKey('a' + '!'.repeat(n) + 'b')).toBe(
            'a' + '!'.repeat(n) + 'b',
        );
        expect(Date.now() - started).toBeLessThan(2_000);
    });

    it('trims the punctuation around a key, whatever the script', () => {
        expect(requirementKey('  «Reload!»  ')).toBe('reload');
        expect(requirementKey('(𝐀 reload 𝟐)!')).toBe('𝐀 reload 𝟐');
        expect(requirementKey('?!…')).toBe('');
        expect(requirementKey('')).toBe('');
    });

    it.each([
        'AC1: Users can reload',
        'AC-2 – Users can reload',
        'AC #3 Users can reload',
        '[AC1] Users can reload',
        '(1) Users can reload',
        '1. Users can reload',
        '2) Users can reload',
        'R2 Users can reload',
        'R2: Users can reload',
        '[R3] Users can reload',
        'Requirement 4. Users can reload',
        '- AC1: Users can reload',
        // #2804 review: emphasis, checkboxes, quotes, pt-BR and Gherkin.
        '**AC1:** Users can reload',
        '*AC1*: Users can reload',
        '`AC1`: Users can reload',
        '__AC1__: Users can reload',
        '- [ ] AC1: Users can reload',
        '- [x] **AC2:** Users can reload',
        '> AC1: Users can reload',
        'CA1: Users can reload',
        'CA-2 – Users can reload',
        'RF01: Users can reload',
        'RN01: Users can reload',
        'RNF02: Users can reload',
        'Critério de aceite 1: Users can reload',
        'Critério de aceitação 2 - Users can reload',
        'Scenario 1: Users can reload',
        'Cenário 2: Users can reload',
        'Cenario 3: Users can reload',
        // QA of #2804: zero-padded and 3-digit labels, common in pt-BR specs.
        'RF001: Users can reload',
        'REQ-001: Users can reload',
        'AC-001: Users can reload',
        'RNF003 - Users can reload',
        'CA-0001 – Users can reload',
        '[RF001] Users can reload',
        '**RF001:** Users can reload',
        'RF100: Users can reload',
        'REQ-120 - Users can reload',
        'REQ-1200: Users can reload',
        'RF0001 Users can reload',
        'Requirement 100: Users can reload',
        'R001 Users can reload',
        '001. Users can reload',
        '01) Users can reload',
        'ac 3: Users can reload',
        '[AC 1] Users can reload',
        'Acceptance criterion 3: Users can reload',
        'AC1.2: Users can reload',
        'Requirement 12 - Users can reload',
        // #2821: user story, use case and test case labels.
        'US-001: Users can reload',
        'UC-001: Users can reload',
        'HU-001: Users can reload',
        'CT001: Users can reload',
        'US1: Users can reload',
        'Requisito Funcional 001: Users can reload',
        'Requisito funcional 2 - Users can reload',
    ])('is not part of the requirement: %s', (text) => {
        expect(withoutLabel(text)).toBe('Users can reload');
        expect(requirementKey(text)).toBe(requirementKey('Users can reload'));
    });

    it.each([
        '10 items per page',
        '1.5 s timeout',
        '2 users can share a note',
        'AC 220 volts input',
        '100. Users',
        'R 2 users online',
        'Rate limit is 10/min',
        'CA 220 volts input',
        'RF 220 MHz band',
        'Card 2 is shown',
        'Cancel 2 orders',
        'Scenarios 2 and 3 run in parallel',
        '> 10 items per page',
        'RF 100 MHz band',
        'REQ 500 requests per second',
        'AC 220V input',
        '100 users online',
        '0.5 s timeout',
        // QA of #2804 (probe): apart from its word, a number with no
        // separator after it is the requirement's own.
        'AC 12 volts input',
        'RF 10 MHz band',
        'REQ 50 per second',
        'AC220 volts input',
        'US 110 volts outlet',
        'CT 64 slices per scan',
    ])('leaves a number the requirement asks for: %s', (text) => {
        expect(withoutLabel(text)).toBe(text);
    });

    it('matches the same criteria with and without labels, in either direction', () => {
        const plain = [
            'The order persists after a page reload',
            'Refunds notify the buyer',
            'Totals round to two decimals',
        ];
        const labelled = plain.map((t, i) => `AC${i + 1}: ${t}`);
        expect(matchPrevious(labelled, plain, { similar: false })).toEqual([
            0, 1, 2,
        ]);
        expect(matchPrevious(plain, labelled, { similar: false })).toEqual([
            0, 1, 2,
        ]);
        // #2804 review: a pt-BR label in bold the judge drops on the re-check.
        expect(
            matchPrevious(
                ['a multa é aplicada uma vez por fatura'],
                ['**CA2:** a multa é aplicada uma vez por fatura'],
                { similar: false },
            ),
        ).toEqual([0]);
        // A re-quote that also cuts words still matches when the task is unchanged.
        expect(
            matchPrevious(['AC1: The order persists after reload'], [plain[0]]),
        ).toEqual([0]);
    });

    it('still keeps apart requirements whose own numbers differ', () => {
        expect(
            matchPrevious(
                ['AC1: Lists at most 10 items'],
                ['Lists at most 20 items'],
            ),
        ).toEqual([undefined]);
        expect(
            matchPrevious(['AC 220 volts input'], ['AC 110 volts input']),
        ).toEqual([undefined]);
        expect(
            matchPrevious(['AC 12 volts input'], ['AC 24 volts input']),
        ).toEqual([undefined]);
    });

    // QA of #2804: the previous run had "RF001: <text>" partial and accepted;
    // the re-check on the same head dropped the label. The acceptance was lost
    // and, across a push, the "was met" note.
    describe.each(['RF001:', 'REQ-001:', 'AC-001:', 'RNF003 -'])(
        'with a zero-padded label (%s)',
        (label) => {
            const text =
                'the guardian receives an email that names the late fee and the new invoice total';
            const previous = (
                state: 'met' | 'partial',
                accepted?: RunTask['requirements'][number]['accepted'],
            ): RunTask[] => [
                {
                    ...before[0],
                    requirements: [
                        {
                            requirement: `${label} ${text}`,
                            state,
                            evidence: [],
                            confidence: 'high',
                            ...(accepted ? { accepted } : {}),
                        },
                    ],
                },
            ];

            it('carries the acceptance to the same requirement without it', () => {
                const result = carryOver(
                    now([
                        {
                            requirement: text,
                            state: 'partial',
                            evidence: [],
                            confidence: 'high',
                        },
                    ]),
                    previous('partial', {
                        by: 'nina',
                        at: '2026-10-05T11:00:00.000Z',
                    }),
                );
                if (result.kind !== 'validated')
                    throw new Error('expected validated');
                expect(
                    result.checks[0].verdict.requirements![0].accepted,
                ).toMatchObject({ by: 'nina' });
                expect(result.passed).toBe(true);
            });

            it('says the requirement was met at the last commit', () => {
                const result = carryOver(
                    now([
                        {
                            requirement: text,
                            state: 'partial',
                            evidence: [],
                            confidence: 'high',
                        },
                    ]),
                    previous('met'),
                );
                if (result.kind !== 'validated')
                    throw new Error('expected validated');
                expect(
                    result.checks[0].verdict.requirements![0].previousState,
                ).toBe('met');
            });

            it('matches in either direction', () => {
                expect(
                    matchPrevious([text], [`${label} ${text}`], {
                        similar: false,
                    }),
                ).toEqual([0]);
                expect(
                    matchPrevious([`${label} ${text}`], [text], {
                        similar: false,
                    }),
                ).toEqual([0]);
            });
        },
    );

    // #2821: the judge adds or drops a user story, use case or test case label.
    it.each([
        'US-001:',
        'UC-001:',
        'HU-001:',
        'CT001:',
        'Requisito Funcional 001:',
    ])('matches a requirement with and without %s', (label) => {
        const text = 'Exports the report as CSV';
        expect(
            matchPrevious([text], [`${label} ${text}`], { similar: false }),
        ).toEqual([0]);
        expect(
            matchPrevious([`${label} ${text}`], [text], { similar: false }),
        ).toEqual([0]);
    });

    it('keeps apart padded labels whose requirement numbers differ', () => {
        expect(
            matchPrevious(
                ['RF001: Lists at most 10 items'],
                ['RF002: Lists at most 20 items'],
            ),
        ).toEqual([undefined]);
    });

    it('says what a labelled requirement was at the last commit', () => {
        const result = carryOver(
            now([
                {
                    requirement: 'AC3: Totals round to two decimals',
                    state: 'partial',
                    evidence: [],
                    confidence: 'high',
                },
            ]),
            [
                {
                    ...before[0],
                    requirements: [
                        {
                            requirement: 'Totals round to two decimals',
                            state: 'met',
                            evidence: [],
                            confidence: 'high',
                        },
                    ],
                },
            ],
        );
        if (result.kind !== 'validated') throw new Error('expected validated');
        expect(result.checks[0].verdict.requirements?.[0].previousState).toBe(
            'met',
        );
    });
});

// QA of #2788: on the same commit the judge split one out-of-scope change into
// one per file, 3 changes became 4, and the reply said "the result changed".
describe('matchRegrouped', () => {
    const change = (text: string, ...files: string[]) => ({
        change: text,
        evidence: files.map((file) => ({ file })),
    });
    const regrouped = (
        nowChanges: ReturnType<typeof change>[],
        beforeChanges: ReturnType<typeof change>[],
    ) =>
        matchRegrouped(
            nowChanges,
            beforeChanges,
            matchOutOfScope(nowChanges, beforeChanges, { sameCommit: true }),
        );

    it('finds a change split into one per file', () => {
        expect(
            regrouped(
                [
                    change(
                        'Adds a minified students fixture',
                        'fixtures/students.min.json',
                    ),
                    change(
                        'Adds a fixture loader',
                        'src/enrollment/students-fixture.ts',
                    ),
                ],
                [
                    change(
                        'Adds a students fixture and its loader',
                        'fixtures/students.min.json',
                        'src/enrollment/students-fixture.ts',
                    ),
                ],
            ),
        ).toEqual([[0], [0]]);
    });

    it('finds two changes merged into one', () => {
        expect(
            regrouped(
                [change('Adds a fixture and its loader', 'a.json', 'b.ts')],
                [
                    change('Adds a fixture', 'a.json'),
                    change('Adds a loader', 'b.ts'),
                ],
            ),
        ).toEqual([[0, 1]]);
    });

    it('never calls it a split when a file is missing, repeated or shared', () => {
        // A file of the whole is cited by no part.
        expect(
            regrouped(
                [change('A', 'a.ts'), change('B', 'b.ts')],
                [change('Whole', 'a.ts', 'b.ts', 'c.ts')],
            ),
        ).toEqual([undefined, undefined]);
        // Two parts on the same file: a second change, not a split.
        expect(
            regrouped(
                [
                    change('Caches refunds', 'a.ts'),
                    change('Logs refunds', 'a.ts'),
                ],
                [change('Adds a refund cache', 'a.ts')],
            ),
        ).toEqual([undefined, undefined]);
        // A part that two earlier changes could hold.
        expect(
            regrouped(
                [change('A', 'a.ts'), change('B', 'b.ts')],
                [change('X', 'a.ts', 'b.ts'), change('Y', 'a.ts', 'c.ts')],
            ),
        ).toEqual([undefined, undefined]);
    });

    // Called on hand-made matches, so each condition is checked on its own.
    describe('on the changes matchOutOfScope left', () => {
        it('never takes a change it already matched as a part', () => {
            expect(
                matchRegrouped(
                    [change('A', 'a.ts'), change('B', 'b.ts')],
                    [change('Whole', 'a.ts', 'b.ts'), change('A', 'a.ts')],
                    [1, undefined],
                ),
            ).toEqual([undefined, undefined]);
        });

        it('never counts a change citing no file as a part', () => {
            expect(
                matchRegrouped(
                    [change('A', 'a.ts'), change('B', 'b.ts'), change('C')],
                    [change('Whole', 'a.ts', 'b.ts')],
                    [undefined, undefined, undefined],
                ),
            ).toEqual([[0], [0], undefined]);
            expect(
                matchRegrouped(
                    [change('Whole', 'a.ts', 'b.ts')],
                    [change('A', 'a.ts'), change('B', 'b.ts'), change('C')],
                    [undefined],
                ),
            ).toEqual([[0, 1]]);
        });

        it('finds a split or a merge beside an unrelated change', () => {
            expect(
                matchRegrouped(
                    [
                        change('A', 'a.ts'),
                        change('B', 'b.ts'),
                        change('Q', 'q.ts'),
                    ],
                    [change('Whole', 'a.ts', 'b.ts'), change('Z', 'z.ts')],
                    [undefined, undefined, undefined],
                ),
            ).toEqual([[0], [0], undefined]);
            expect(
                matchRegrouped(
                    [change('Whole', 'a.ts', 'b.ts'), change('Q', 'q.ts')],
                    [
                        change('A', 'a.ts'),
                        change('B', 'b.ts'),
                        change('Z', 'z.ts'),
                    ],
                    [undefined, undefined],
                ),
            ).toEqual([[0, 1], undefined]);
        });

        it('never merges parts another change of this run could hold', () => {
            expect(
                matchRegrouped(
                    [change('X', 'a.ts', 'b.ts'), change('Y', 'a.ts', 'c.ts')],
                    [change('A', 'a.ts'), change('B', 'b.ts')],
                    [undefined, undefined],
                ),
            ).toEqual([undefined, undefined]);
        });

        // #2804 review: the whole split here would also be a part of the
        // third change, which then read as the same earlier changes.
        it('never merges an earlier change it already split', () => {
            expect(
                matchRegrouped(
                    [
                        change('A', 'a.ts'),
                        change('B', 'b.ts'),
                        change('Reworks all', 'a.ts', 'b.ts', 'c.ts'),
                    ],
                    [change('Whole', 'a.ts', 'b.ts'), change('C', 'c.ts')],
                    [undefined, undefined, undefined],
                ),
            ).toEqual([[0], [0], undefined]);
        });

        it('never takes a part citing a file outside the whole', () => {
            expect(
                matchRegrouped(
                    [change('A', 'a.ts', 'd.ts'), change('B', 'b.ts')],
                    [change('Whole', 'a.ts', 'b.ts', 'c.ts')],
                    [undefined, undefined],
                ),
            ).toEqual([undefined, undefined]);
        });
    });

    it('never regroups a change already matched, or one citing no file', () => {
        expect(
            regrouped(
                [
                    change('Kept', 'a.ts', 'b.ts'),
                    change('A', 'a.ts'),
                    change('B', 'b.ts'),
                ],
                [change('Kept', 'a.ts', 'b.ts')],
            ),
        ).toEqual([undefined, undefined, undefined]);
        expect(
            regrouped([change('A'), change('B')], [change('Whole')]),
        ).toEqual([undefined, undefined]);
    });
});

// QA of #2804 (harness A2): the one match carryOver and sameResult share.
describe('matchChanges', () => {
    const change = (text: string, ...files: string[]) => ({
        change: text,
        evidence: files.map((file) => ({ file })),
    });
    const whole = change('Adds a fixture and its loader', 'a.json', 'b.ts');

    it('across commits, matches by the exact text alone', () => {
        expect(
            matchChanges(
                [
                    change(whole.change, 'a.json'),
                    change('Adds a loader', 'b.ts'),
                ],
                [whole],
                { sameCommit: false },
            ),
        ).toEqual([[0], undefined]);
    });

    it('on one commit, matches a reworded change on the same files', () => {
        expect(
            matchChanges(
                [change('Adds a JSON fixture with a loader', 'a.json', 'b.ts')],
                [whole],
                { sameCommit: true },
            ),
        ).toEqual([[0]]);
    });

    it('on one commit, a split whose part keeps the exact text of the whole', () => {
        expect(
            matchChanges(
                [
                    change(whole.change, 'a.json'),
                    change('Adds a loader', 'b.ts'),
                ],
                [whole],
                { sameCommit: true },
            ),
        ).toEqual([[0], [0]]);
    });

    it('on one commit, a merge whose whole keeps the exact text of a part', () => {
        expect(
            matchChanges(
                [change('Adds a fixture', 'a.json', 'b.ts')],
                [
                    change('Adds a fixture', 'a.json'),
                    change('Adds a loader', 'b.ts'),
                ],
                { sameCommit: true },
            ),
        ).toEqual([[0, 1]]);
    });

    it('keeps the text match when the judge cites one more file and nothing regroups', () => {
        expect(
            matchChanges([whole], [change(whole.change, 'a.json')], {
                sameCommit: true,
            }),
        ).toEqual([[0]]);
    });

    it('on one commit, a split beside an unchanged change on one of its files', () => {
        // Matched first, the unchanged change can't stand in for a part.
        expect(
            matchChanges(
                [
                    change('Adds a JSON fixture', 'a.json'),
                    change('Adds a loader', 'b.ts'),
                    change('Renames a field', 'a.json'),
                ],
                [whole, change('Renames a field', 'a.json')],
                { sameCommit: true },
            ),
        ).toEqual([[0], [0], [1]]);
    });

    it('on one commit, leaves a new change unmatched', () => {
        expect(
            matchChanges(
                [
                    change(whole.change, 'a.json'),
                    change('Adds a loader', 'b.ts'),
                    change('Adds a Redis cache', 'cache.ts'),
                ],
                [whole],
                { sameCommit: true },
            ),
        ).toEqual([[0], [0], undefined]);
    });

    it('never counts an earlier change twice: a clean split takes it from the text match', () => {
        expect(
            matchChanges(
                [
                    change(whole.change, 'a.json', 'new.ts'),
                    change('Adds a JSON fixture', 'a.json'),
                    change('Adds a loader', 'b.ts'),
                ],
                [whole],
                { sameCommit: true },
            ),
        ).toEqual([undefined, [0], [0]]);
    });

    // #2819 review: the judge moved a file from one change to another and
    // kept both texts. Every change is matched by its text, so nothing is
    // left over for a regrouping to account for.
    it('keeps the text matches when the judge only moves a file between two changes', () => {
        expect(
            matchChanges(
                [
                    change('Registers the module', 'app.ts', 'loader.ts'),
                    change('Adds a fixture and its loader', 'a.json'),
                ],
                [
                    change(
                        'Adds a fixture and its loader',
                        'a.json',
                        'loader.ts',
                        'app.ts',
                    ),
                    change('Registers the module', 'app.ts'),
                ],
                { sameCommit: true },
            ),
        ).toEqual([[1], [0]]);
        expect(
            matchChanges(
                [
                    change('Adds a view', 'b.ts'),
                    change('Adds a fixture', 'a.json', 'b.ts', 'c.ts'),
                ],
                [
                    change('Adds a fixture', 'a.json', 'b.ts'),
                    change('Adds a view', 'c.ts'),
                ],
                { sameCommit: true },
            ),
        ).toEqual([[1], [0]]);
    });

    // #2819 review, round 2: the judge also reworded the accepted change.
    // The split that takes the accepted change is not the one T's text
    // match points to, so T keeps its own earlier change.
    it('keeps a text match whose earlier change no regrouping takes', () => {
        expect(
            matchChanges(
                [
                    change('Registers the module', 'app.ts', 'loader.ts'),
                    change('Adds a JSON fixture', 'a.json'),
                ],
                [
                    change(
                        'Adds a fixture and its loader',
                        'a.json',
                        'loader.ts',
                        'app.ts',
                    ),
                    change('Registers the module', 'app.ts'),
                ],
                { sameCommit: true },
            ),
        ).toEqual([[1], undefined]);
    });
});

describe('carryOver of a regrouped out-of-scope change', () => {
    const accepted = {
        by: 'nina',
        reason: 'fixture',
        at: '2026-10-05T11:00:00.000Z',
    };
    const run = (outOfScope: RunTask['outOfScope']): RunTask[] => [
        { ...before[0], requirements: [], outOfScope },
    ];
    const check = (
        outOfScope: Validated['checks'][number]['verdict']['outOfScope'],
    ): Validated => {
        const outcome = now([]);
        outcome.checks[0].verdict.outOfScope = outOfScope;
        return outcome;
    };
    const acceptedOf = (result: BusinessValidationOutcome) => {
        if (result.kind !== 'validated') throw new Error('expected validated');
        return (result.checks[0].verdict.outOfScope ?? []).map(
            (c) => c.accepted?.by,
        );
    };
    const parts = [
        { change: 'Adds a fixture', evidence: [{ file: 'a.json' }] },
        { change: 'Adds a loader', evidence: [{ file: 'b.ts' }] },
    ];
    const whole = {
        change: 'Adds a fixture and its loader',
        evidence: [{ file: 'a.json' }, { file: 'b.ts' }],
    };

    it('keeps an acceptance on every part of a split, on the same commit', () => {
        expect(
            acceptedOf(
                carryOver(check(parts), run([{ ...whole, accepted }]), {
                    sameCommit: true,
                }),
            ),
        ).toEqual(['nina', 'nina']);
    });

    it('never after a push', () => {
        expect(
            acceptedOf(carryOver(check(parts), run([{ ...whole, accepted }]))),
        ).toEqual([undefined, undefined]);
    });

    // QA of #2804 (harness A2): one part keeps the whole's exact text.
    it('keeps it on every part when one part keeps the exact text of the whole', () => {
        const kept = { ...parts[0], change: whole.change };
        expect(
            acceptedOf(
                carryOver(
                    check([kept, parts[1]]),
                    run([{ ...whole, accepted }]),
                    { sameCommit: true },
                ),
            ),
        ).toEqual(['nina', 'nina']);
    });

    it('keeps it on a merge whose whole keeps the exact text of one part', () => {
        const kept = { ...whole, change: parts[0].change };
        expect(
            acceptedOf(
                carryOver(
                    check([kept]),
                    run(parts.map((p) => ({ ...p, accepted }))),
                    { sameCommit: true },
                ),
            ),
        ).toEqual(['nina']);
    });

    // #2819 review: a file moved between two changes that kept their texts
    // is not a split: the acceptance stays on the change that was accepted.
    it('never copies it to another change when the judge only moves a file', () => {
        expect(
            acceptedOf(
                carryOver(
                    check([
                        {
                            change: 'Registers the module',
                            evidence: [{ file: 'app.ts' }, { file: 'b.ts' }],
                        },
                        { ...parts[0], change: whole.change },
                    ]),
                    run([
                        {
                            ...whole,
                            evidence: [...whole.evidence, { file: 'app.ts' }],
                            accepted,
                        },
                        {
                            change: 'Registers the module',
                            evidence: [{ file: 'app.ts' }],
                        },
                    ]),
                    { sameCommit: true },
                ),
            ),
        ).toEqual([undefined, 'nina']);
    });

    it('never copies it to a text match when the accepted change is also reworded', () => {
        expect(
            acceptedOf(
                carryOver(
                    check([
                        {
                            change: 'Registers the module',
                            evidence: [{ file: 'app.ts' }, { file: 'b.ts' }],
                        },
                        { ...parts[0], change: 'Adds a JSON fixture' },
                    ]),
                    run([
                        {
                            ...whole,
                            evidence: [...whole.evidence, { file: 'app.ts' }],
                            accepted,
                        },
                        {
                            change: 'Registers the module',
                            evidence: [{ file: 'app.ts' }],
                        },
                    ]),
                    { sameCommit: true },
                ),
            ),
        ).toEqual([undefined, undefined]);
    });

    it('keeps it on a merge only when every part had the same one', () => {
        expect(
            acceptedOf(
                carryOver(
                    check([whole]),
                    run(parts.map((p) => ({ ...p, accepted }))),
                    { sameCommit: true },
                ),
            ),
        ).toEqual(['nina']);
        expect(
            acceptedOf(
                carryOver(
                    check([whole]),
                    run([{ ...parts[0], accepted }, parts[1]]),
                    { sameCommit: true },
                ),
            ),
        ).toEqual([undefined]);
        for (const other of [
            { ...accepted, by: 'ivo' },
            { ...accepted, reason: 'another reason' },
            { ...accepted, movedTo: 'SAA-200' },
        ]) {
            expect(
                acceptedOf(
                    carryOver(
                        check([whole]),
                        run([
                            { ...parts[0], accepted },
                            { ...parts[1], accepted: other },
                        ]),
                        { sameCommit: true },
                    ),
                ),
            ).toEqual([undefined]);
        }
    });
});
