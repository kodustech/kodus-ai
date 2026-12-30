import {
    checkFixPlaces,
    fixPlaces,
    mapOldToNew,
    parseHunks,
    quotedRow,
    readersNote,
    readForFix,
    touchingHunks,
    windowAround,
    type CheckFixDeps,
    type PathWindows,
} from './fix-verify';

const patch = '@@ -10,2 +10,3 @@\n ctx\n-bad();\n+good();\n+more();';

describe('places and hunks', () => {
    it('dedupes by file:line, skips unlocated steps and caps at 12', () => {
        const places = fixPlaces({
            filePath: 'a.ts',
            startLine: 5,
            endLine: 7,
            occurrences: [{ filePath: 'a.ts', startLine: 5 }],
            evidence: {
                attackPath: [
                    { file: 'a.ts', line: 5 },
                    { file: 'b.ts', line: 1, located: 'unlocated' },
                    ...Array.from({ length: 20 }, (_, i) => ({
                        file: 'c.ts',
                        line: i + 1,
                    })),
                ],
            },
        });
        expect(places).toHaveLength(12);
        expect(places[0]).toMatchObject({
            file: 'a.ts',
            endLine: 7,
            roles: ['primary', 'path', 'occurrence'],
        });
        expect(places.some((p) => p.file === 'b.ts')).toBe(false);
    });

    it('maps an old line through hunks and windows a file', () => {
        const hunks = parseHunks(patch);
        expect(hunks).toHaveLength(1);
        expect(mapOldToNew(hunks, 3)).toBe(3);
        expect(mapOldToNew(hunks, 40)).toBe(41);
        expect(
            touchingHunks(hunks, {
                file: 'x',
                line: 40,
                endLine: 40,
                roles: ['primary'],
            }),
        ).toHaveLength(0);
        expect(windowAround('1\n2\n3\n4\n5', 3, 1)).toEqual({
            from: 2,
            text: '2\n3\n4',
        });
    });

    it('accepts only an added row of the place hunk, absent before, present after, not a comment', () => {
        const h = parseHunks(patch);
        const after = 'ctx\ngood();\nmore();';
        expect(quotedRow('good();', h, 'ctx\nbad();', after)).toBe('good();');
        expect(quotedRow('ctx', h, 'x', after)).toBeUndefined();
        expect(quotedRow('bad();', h, 'bad();', 'bad();')).toBeUndefined();
        expect(
            quotedRow(
                '// good();',
                parseHunks('@@ -1,1 +1,1 @@\n-a\n+// good();'),
                'a',
                '// good();',
            ),
        ).toBeUndefined();
    });

    it('finds the exact added row inside a sentence, and never one the PR did not add', () => {
        const row = 'params: { ...filters, client_id: clientId },';
        const h = parseHunks(
            `@@ -1,1 +1,2 @@\n-params: { client_id: clientId, ...filters },\n+${row}\n+ok();`,
        );
        const before = 'params: { client_id: clientId, ...filters },';
        const after = `${row}\nok();`;
        expect(
            quotedRow(`Line 1 now reads \`${row}\` so`, h, before, after),
        ).toBe(row);
        // A few characters inside a sentence prove nothing.
        expect(
            quotedRow('it calls ok(); at the end', h, before, after),
        ).toBeUndefined();
        expect(
            quotedRow(
                'now `params: { client_id: session.clientId }` is sent',
                h,
                before,
                after,
            ),
        ).toBeUndefined();
    });
});

describe('reads and notes', () => {
    it('tells a size refusal from a failure', async () => {
        expect(
            await readForFix(async () => {
                throw new Error('a.go is 20775 bytes, more than 16000');
            }),
        ).toEqual({ ok: false, why: 'too-large' });
        expect(
            await readForFix(async () => {
                throw new Error('boom');
            }),
        ).toEqual({ ok: false, why: 'error' });
        expect(
            await readForFix(async () => {
                throw new Error('more than 5000 requests this hour');
            }),
        ).toEqual({ ok: false, why: 'error' });
        const stop = new AbortController();
        const pending = readForFix(() => new Promise(() => {}), stop.signal);
        stop.abort();
        expect(await pending).toEqual({ ok: false, why: 'error' });
        expect(await readForFix(async () => null)).toEqual({
            ok: false,
            why: 'missing',
        });
    });

    it('notes untouched production readers only from a fresh check', () => {
        const check = {
            status: 'clear',
            readers: [
                { file: 'p.ts', line: 1, kind: 'production' },
                { file: 'q.ts', line: 2, kind: 'production' },
                { file: 't.spec.ts', line: 3, kind: 'test' },
            ],
        };
        expect(readersNote(check, new Set(['q.ts']))).toEqual({
            untouched: 1,
            sample: [{ file: 'p.ts', line: 1 }],
        });
        expect(readersNote({ ...check, status: 'stale' }, new Set())).toBe(
            undefined,
        );
    });
});

describe('checkFixPlaces', () => {
    const base = (over: Partial<CheckFixDeps> = {}): CheckFixDeps => ({
        issue: { filePath: 'a.ts', startLine: 11 },
        patches: new Map([['a.ts', patch]]),
        beforeRef: 'b'.repeat(40),
        afterRef: 'a'.repeat(40),
        read: async (ref) => ({
            ok: true,
            text: ref.startsWith('b')
                ? 'x\n'.repeat(9) + 'ctx\nbad();'
                : 'x\n'.repeat(9) + 'ctx\ngood();\nmore();',
        }),
        ask: async () => ({ result: 'fixed', evidence: 'good();' }),
        askPath: async () => ({ result: 'uncertain', evidence: '' }),
        ...over,
    });

    it('limits model requests to six touched places and keeps the rest unconfirmed', async () => {
        const ask = jest.fn(async () => ({
            result: 'fixed' as const,
            evidence: 'good();',
        }));
        const lines = Array.from({ length: 8 }, (_, i) => 100 * (i + 1));
        const many = lines
            .map((n) => `@@ -${n},1 +${n},1 @@\n-bad();\n+good();`)
            .join('\n');
        const result = await checkFixPlaces(
            base({
                issue: {
                    filePath: 'a.ts',
                    startLine: 100,
                    occurrences: lines.slice(1).map((n) => ({
                        filePath: 'a.ts',
                        startLine: n,
                    })),
                },
                patches: new Map([['a.ts', many]]),
                read: async (ref) => ({
                    ok: true,
                    text: ref.startsWith('b') ? 'bad();' : 'good();',
                }),
                ask,
            }),
        );
        expect(ask).toHaveBeenCalledTimes(6);
        expect(result).toMatchObject({
            verdict: 'not_confirmed',
            reason: 'also at 2 places',
        });
    });

    it('does not confirm a fix whose attack path left no room to look at the other places', async () => {
        // The path's steps come first and fill the places it looks at.
        const check = (steps: number) =>
            checkFixPlaces(
                base({
                    issue: {
                        filePath: 'a.ts',
                        startLine: 11,
                        evidence: {
                            attackPath: Array.from(
                                { length: steps },
                                (_, i) => ({
                                    file: 'a.ts',
                                    line: 100 + i,
                                    located: 'exact' as const,
                                }),
                            ),
                        },
                        occurrences: [{ filePath: 'b.ts', startLine: 5 }],
                    },
                }),
            );
        expect(await check(3)).toMatchObject({ verdict: 'not_confirmed' });
        expect(await check(11)).toMatchObject({
            verdict: 'not_confirmed',
            code: 'also-at',
            reason: 'also at 1 more place',
        });
    });

    describe('an attack that passes through code the PR left as it was', () => {
        const issue = {
            filePath: 'a.ts',
            startLine: 11,
            evidence: {
                attackPath: [
                    { file: 'b.ts', line: 3, located: 'exact' as const },
                    { file: 'a.ts', line: 11, located: 'exact' as const },
                    {
                        file: 'other-service/x.go',
                        line: 9,
                        note: 'trusts the caller',
                        located: 'unlocated' as const,
                    },
                ],
            },
        };

        it('is confirmed when the whole path is judged closed, on the line already quoted', async () => {
            const askPath = jest.fn(async (_path: PathWindows) => ({
                result: 'fixed' as const,
                evidence: 'good();',
            }));
            const result = await checkFixPlaces(base({ issue, askPath }));
            expect(result?.verdict).toBe('confirmed');
            const [path] = askPath.mock.calls[0];
            expect(path.steps.map((s) => s.file).sort()).toEqual([
                'a.ts',
                'b.ts',
            ]);
            expect(path.elsewhere).toEqual([
                'other-service/x.go: trusts the caller',
            ]);
        });

        it.each([
            { result: 'unchanged' as const, evidence: 'good();' },
            { result: 'uncertain' as const, evidence: '' },
            // A line the PR did not add proves nothing.
            { result: 'fixed' as const, evidence: 'invented();' },
        ])('stays open on $result, $evidence', async (answer) => {
            expect(
                await checkFixPlaces(
                    base({ issue, askPath: async () => answer }),
                ),
            ).toMatchObject({ verdict: 'not_confirmed', code: 'path-open' });
        });

        it('stays open, with no question asked, when a step cannot be read or changed since', async () => {
            const askPath = jest.fn();
            const { read } = base();
            const unread = await checkFixPlaces(
                base({
                    issue,
                    askPath,
                    read: async (ref, path) =>
                        path === 'b.ts'
                            ? { ok: false, why: 'error' }
                            : read(ref, path),
                }),
            );
            const later = await checkFixPlaces(
                base({
                    issue,
                    askPath,
                    changedAfterMerge: async (path) => path === 'b.ts',
                }),
            );
            for (const result of [unread, later])
                expect(result).toMatchObject({
                    verdict: 'not_confirmed',
                    code: 'path-unchecked',
                });
            expect(askPath).not.toHaveBeenCalled();
        });

        it('never asks about the path when the place it ends at is not corrected', async () => {
            const askPath = jest.fn();
            await checkFixPlaces(
                base({
                    issue,
                    askPath,
                    ask: async () => ({ result: 'unchanged', evidence: '' }),
                }),
            );
            expect(askPath).not.toHaveBeenCalled();
        });
    });

    it('returns nothing when the PR touches none of the places', async () => {
        expect(
            await checkFixPlaces(base({ patches: new Map() })),
        ).toBeUndefined();
    });
});
