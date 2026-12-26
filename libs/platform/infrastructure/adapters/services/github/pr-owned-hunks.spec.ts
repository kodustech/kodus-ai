import { hunkNewRanges, keepHunksWithin, prOwnedLines } from './pr-owned-hunks';

const patch = (...hunks: string[]) => hunks.join('\n');

const owned = patch(
    '@@ -1,2 +1,3 @@',
    ' context',
    '+added by the pull request',
    ' context',
);
const merged = patch(
    '@@ -460,3 +460,7 @@',
    ' context',
    '+came in with the merge of the base branch',
    ' context',
);

describe('pr-owned hunks', () => {
    it('reads each hunk range, with the count omitted or explicit', () => {
        expect(
            hunkNewRanges(
                patch('@@ -1 +1 @@', '-a', '+b', '@@ -10,3 +20,5 @@', ' x'),
            ),
        ).toEqual([
            [1, 1],
            [20, 24],
        ]);
    });

    it('keeps a hunk whose range is inside the pull request', () => {
        expect(keepHunksWithin(owned, hunkNewRanges(owned))).toBe(owned);
    });

    it('returns null when every hunk came from the merge', () => {
        expect(keepHunksWithin(merged, hunkNewRanges(owned))).toBeNull();
    });

    it('keeps the pull request hunk and drops the merged-in one', () => {
        expect(
            keepHunksWithin(patch(owned, merged), hunkNewRanges(owned)),
        ).toBe(owned);
    });

    it('clips lines outside the range at the edge of an overlapping hunk', () => {
        const compare = patch(
            '@@ -8,4 +8,6 @@',
            ' a',
            '+b',
            ' c',
            ' d',
            ' e',
            ' f',
        );
        // The PR owns lines 1-10; the compare hunk runs from 8 past it.
        expect(keepHunksWithin(compare, [[1, 10]])).toBe(
            patch('@@ -8,2 +8,3 @@', ' a', '+b', ' c'),
        );
    });

    it('drops a merged-in addition inside an overlapping hunk', () => {
        const compare = patch(
            '@@ -1,2 +1,4 @@',
            ' a',
            '+added by the pull request',
            '+came in with the merge',
            ' b',
        );
        expect(keepHunksWithin(compare, [[1, 2]])).toBe(
            patch('@@ -1,1 +1,2 @@', ' a', '+added by the pull request'),
        );
    });

    it('splits an overlapping hunk around a gap between PR ranges', () => {
        const compare = patch(
            '@@ -1,3 +1,5 @@',
            ' a',
            '+merged one',
            ' b',
            '+merged two',
            ' c',
        );
        expect(
            keepHunksWithin(compare, [
                [1, 1],
                [5, 5],
            ]),
        ).toBe(patch('@@ -1,1 +1,1 @@', ' a', '@@ -3,1 +5,1 @@', ' c'));
    });

    // A base-branch edit 2 lines from the PR's change is context in the PR
    // diff, but the compare from the last review carries it as a change.
    describe('a base-branch change inside the context of a PR hunk', () => {
        const pr = patch(
            '@@ -30,7 +30,8 @@ export function createOrder(input) {',
            '   const lines = input.lines;',
            '   for (const line of lines) {',
            '-    total += line.price;',
            '+    total += line.price * line.quantity;',
            '+    count += line.quantity;',
            '     const qty = Math.max(1, line.quantity);',
            '   }',
            '   return total;',
        );
        const compare = patch(
            '@@ -31,6 +31,7 @@ export function createOrder(input) {',
            '   for (const line of lines) {',
            '     total += line.price * line.quantity;',
            '-    const qty = line.quantity;',
            '+    count += line.quantity;',
            '+    const qty = Math.max(1, line.quantity);',
            '   }',
            '   return total;',
        );

        it('keeps the PR line as a change and the merged-in line as context', () => {
            expect(
                keepHunksWithin(compare, hunkNewRanges(pr), prOwnedLines(pr)),
            ).toBe(
                patch(
                    '@@ -31,5 +31,6 @@ export function createOrder(input) {',
                    '   for (const line of lines) {',
                    '     total += line.price * line.quantity;',
                    '+    count += line.quantity;',
                    '     const qty = Math.max(1, line.quantity);',
                    '   }',
                    '   return total;',
                ),
            );
        });

        it('returns null when the only change since the review is the merged-in line', () => {
            const onlyMerged = patch(
                '@@ -33,3 +33,3 @@',
                '     count += line.quantity;',
                '-    const qty = line.quantity;',
                '+    const qty = Math.max(1, line.quantity);',
                '   }',
            );
            expect(
                keepHunksWithin(
                    onlyMerged,
                    hunkNewRanges(pr),
                    prOwnedLines(pr),
                ),
            ).toBeNull();
        });

        it('keeps a deletion the PR diff also deletes', () => {
            const withPrDeletion = patch(
                '@@ -32,2 +32,2 @@',
                '-    total += line.price;',
                '+    total += line.price * line.quantity;',
                '     count += line.quantity;',
            );
            expect(
                keepHunksWithin(
                    withPrDeletion,
                    hunkNewRanges(pr),
                    prOwnedLines(pr),
                ),
            ).toBe(withPrDeletion);
        });
    });

    describe("the pull request's own changes since the review", () => {
        it('keeps a deletion that follows an earlier push replacement', () => {
            // Push 1 replaced validate(); push 2 deletes authorize(). The PR
            // diff lists both deletions before the addition.
            const pr = patch(
                '@@ -1,5 +1,4 @@',
                ' function handle(user, input) {',
                '-  validate(input);',
                '-  authorize(user, input.orgId);',
                '+  validateStrict(input);',
                '   return run(input);',
                ' }',
            );
            const compare = patch(
                '@@ -1,5 +1,4 @@',
                ' function handle(user, input) {',
                '   validateStrict(input);',
                '-  authorize(user, input.orgId);',
                '   return run(input);',
                ' }',
            );
            expect(
                keepHunksWithin(compare, hunkNewRanges(pr), prOwnedLines(pr)),
            ).toBe(compare);
        });

        // The reviewed commit set the line to X; the push sets it to Y.
        const reviewedPr = patch(
            '@@ -1,3 +1,3 @@',
            ' a',
            '-line 10',
            '+X',
            ' b',
        );
        const reworkedPr = patch(
            '@@ -1,3 +1,3 @@',
            ' a',
            '-line 10',
            '+Y',
            ' b',
        );

        it('keeps what a reworked PR line replaced', () => {
            const compare = patch('@@ -1,3 +1,3 @@', ' a', '-X', '+Y', ' b');
            expect(
                keepHunksWithin(
                    compare,
                    hunkNewRanges(reworkedPr),
                    prOwnedLines(reworkedPr, reviewedPr),
                ),
            ).toBe(compare);
        });

        // The PR added load/assertOwner/charge; the push deletes one.
        it.each([
            ['first', 'load();', ['assertOwner();', 'charge();']],
            ['middle', 'assertOwner();', ['load();', 'charge();']],
            ['last', 'charge();', ['load();', 'assertOwner();']],
        ])(
            'keeps a push that only deletes the %s line of a PR addition',
            (_where, gone, left) => {
                const all = ['load();', 'assertOwner();', 'charge();'];
                const prNow = [
                    '@@ -1,2 +1,4 @@',
                    ' a',
                    ...left.map((l) => `+${l}`),
                    ' b',
                ].join('\n');
                const prAtReview = [
                    '@@ -1,2 +1,5 @@',
                    ' a',
                    ...all.map((l) => `+${l}`),
                    ' b',
                ].join('\n');
                const push = [
                    '@@ -1,5 +1,4 @@',
                    ' a',
                    ...all.map((l) => `${l === gone ? '-' : ' '}${l}`),
                    ' b',
                ].join('\n');

                expect(
                    keepHunksWithin(
                        push,
                        hunkNewRanges(prNow),
                        prOwnedLines(prNow, prAtReview),
                    ),
                ).toBe(push);
            },
        );

        it('drops a push that only reverts a PR line back to base', () => {
            const compare = patch(
                '@@ -1,3 +1,3 @@',
                ' a',
                '-X',
                '+line 10',
                ' b',
            );
            const pr = patch('@@ -1,3 +1,3 @@', ' a', ' line 10', ' b');
            expect(
                keepHunksWithin(
                    compare,
                    [[1, 3]],
                    prOwnedLines(pr, reviewedPr),
                ),
            ).toBeNull();
        });
    });

    // Real merge + push histories, diffed the way git prints them.
    describe('after the base branch is merged into the pull request', () => {
        const run = (h: {
            base: string[];
            reviewed: string[];
            main: string[];
            head: string[];
        }): string | null => {
            const pr = unifiedDiff(h.main, h.head);
            return keepHunksWithin(
                unifiedDiff(h.reviewed, h.head),
                hunkNewRanges(pr),
                prOwnedLines(pr, unifiedDiff(h.base, h.reviewed)),
            );
        };

        const closeOrder = [
            'async function closeOrder(order, user) {',
            '  assertOpen(order);',
            "  await audit.log('close', order.id, user.id);",
            "  order.status = 'closed';",
            '  notify(user);',
            '  return save(order);',
            '}',
        ];
        const replace = (lines: string[], from: string, to: string[]) =>
            lines.flatMap((line) => (line === from ? to : [line]));

        it('drops a line the merge deleted next to the push own edit', () => {
            const reviewed = replace(closeOrder, '  return save(order);', [
                '  return persist(order);',
            ]);
            const audit = "  await audit.log('close', order.id, user.id);";
            const main = replace(closeOrder, audit, []);
            const merged = replace(reviewed, audit, []);
            const head = replace(merged, "  order.status = 'closed';", [
                '  order.status = OrderStatus.Closed;',
            ]);
            const out = run({ base: closeOrder, reviewed, main, head });
            expect(out).toContain("-  order.status = 'closed';");
            expect(out).toContain('+  order.status = OrderStatus.Closed;');
            expect(out).not.toContain('audit.log');

            const insertOnly = replace(merged, "  order.status = 'closed';", [
                '  order.closedAt = new Date();',
                "  order.status = 'closed';",
            ]);
            const out2 = run({
                base: closeOrder,
                reviewed,
                main,
                head: insertOnly,
            });
            expect(out2).toContain('+  order.closedAt = new Date();');
            expect(out2).not.toContain('audit.log');
        });

        it.each([
            ['reverts to base', ['a', 'l10', 'b'], 'l10'],
            ['resolves to main', ['a', 'M', 'b'], 'M'],
        ])(
            'drops a line the push %s beside one the PR still adds',
            (_what, main, taken) => {
                expect(
                    run({
                        base: ['a', 'l10', 'b'],
                        reviewed: ['a', 'X', 'Y', 'b'],
                        main,
                        head: ['a', taken, 'Y', 'b'],
                    }),
                ).toBeNull();
            },
        );

        it('keeps a push deletion of a line the PR had rewritten', () => {
            const base = [
                'async function remove(user, project) {',
                '  load(project);',
                '  if (!canDelete(user, project)) return;',
                '  await project.destroy();',
                '}',
            ];
            const reviewed = replace(
                base,
                '  if (!canDelete(user, project)) return;',
                [
                    '  if (!canDelete(user, project)) throw new ForbiddenError();',
                ],
            );
            const head = replace(
                reviewed,
                '  if (!canDelete(user, project)) throw new ForbiddenError();',
                [],
            );
            const out = run({ base, reviewed, main: base, head });
            expect(out).toContain(
                '-  if (!canDelete(user, project)) throw new ForbiddenError();',
            );
        });

        it('drops merged deletions of a common line the PR also added', () => {
            const base = [
                'export function loadUser(id, opts) {',
                '  if (opts.legacy) {',
                '    return null;',
                '  }',
                '  return users.get(id);',
                '}',
                '',
                'export function other() {',
                '  return 1;',
                '}',
            ];
            // The PR adds a function holding the same `return null;` / `}`.
            const reviewed = [
                ...base,
                '',
                'export function findUser(id) {',
                '  if (!id) {',
                '    return null;',
                '  }',
                '  return users.find(id);',
                '}',
            ];
            const legacy = ['  if (opts.legacy) {', '    return null;', '  }'];
            const dropLegacy = (lines: string[]) =>
                lines.filter((line, idx) => !(idx >= 1 && idx <= 3));
            const main = dropLegacy(base);
            const head = dropLegacy(reviewed);
            head.splice(1, 0, '  assertId(id);');
            const out = run({ base, reviewed, main, head }) ?? '';
            expect(out).toContain('+  assertId(id);');
            for (const line of legacy) {
                expect(out).not.toContain(`-${line}`);
            }
        });

        it('keeps an own deletion below a line the merge inserted', () => {
            const base = [
                'async function handle(user, input) {',
                '  validate(input);',
                '  const org = await loadOrg(input.orgId);',
                '  authorize(user, org);',
                '  return run(input);',
                '}',
            ];
            const reviewed = replace(base, '  validate(input);', [
                '  validateStrict(input);',
            ]);
            const metrics = '  metrics.count("handler", org.id);';
            const main = replace(base, '  authorize(user, org);', [
                metrics,
                '  authorize(user, org);',
            ]);
            const head = replace(reviewed, '  authorize(user, org);', [
                metrics,
            ]);
            const out = run({ base, reviewed, main, head });
            expect(out).toContain('-  authorize(user, org);');
            expect(out).toContain(` ${metrics}`);
            expect(out).not.toContain(`+${metrics}`);
        });

        it('keeps every own change and no merged one across random histories', () => {
            const random = mulberry32(2838);
            for (let i = 0; i < 1500; i++) {
                const h = randomHistory(random);
                const out = run(h) ?? '';
                const lines = out.split('\n');
                const removed = new Set(
                    lines
                        .filter((l) => l.startsWith('-'))
                        .map((l) => l.slice(1)),
                );
                const context = `case ${i}\n${out}`;
                for (const line of h.reviewed) {
                    const inBase = h.base.includes(line);
                    const inMain = h.main.includes(line);
                    const inHead = h.head.includes(line);
                    // The merge deleted it: never the PR's deletion.
                    if (inBase && !inMain) {
                        expect([context, removed.has(line)]).toEqual([
                            context,
                            false,
                        ]);
                    }
                    // The push replaced a line the PR had added, or deleted
                    // one the PR had rewritten.
                    if (
                        !inBase &&
                        (h.reworked.includes(line) ||
                            h.removedRewrites.includes(line))
                    ) {
                        expect([context, removed.has(line)]).toEqual([
                            context,
                            true,
                        ]);
                    }
                    // The push deleted a base line: the PR deletes it too.
                    if (inBase && inMain && !inHead) {
                        expect([context, removed.has(line)]).toEqual([
                            context,
                            true,
                        ]);
                    }
                }
                expectConsistentHeaders(out, context);
            }
        });
    });

    it('keeps a deletion at the end of a PR hunk, one past its range', () => {
        const pr = patch('@@ -1,4 +1,3 @@', ' a', ' b', ' c', '-d');
        const compare = patch('@@ -2,3 +2,2 @@', ' b', ' c', '-d');
        expect(
            keepHunksWithin(compare, hunkNewRanges(pr), prOwnedLines(pr)),
        ).toBe(compare);
    });

    it('handles a single block of thousands of lines quickly', () => {
        const n = 10000;
        const old = Array.from({ length: n }, (_, i) => `old ${i}`);
        const next = Array.from({ length: n }, (_, i) => `new ${i}`);
        const pr = unifiedDiff(old, next);
        const started = Date.now();
        const out = keepHunksWithin(pr, hunkNewRanges(pr), prOwnedLines(pr));
        expect(Date.now() - started).toBeLessThan(2000);
        expect(out).toBe(pr);
    });
});

/** Line diff printed like git: 3 context lines, a block's deletions first. */
function unifiedDiff(a: string[], b: string[]): string {
    // Equal prefix/suffix are trimmed so the large-block case stays linear.
    let pre = 0;
    while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
    let suf = 0;
    while (
        suf < a.length - pre &&
        suf < b.length - pre &&
        a[a.length - 1 - suf] === b[b.length - 1 - suf]
    )
        suf++;
    const am = a.slice(pre, a.length - suf);
    const bm = b.slice(pre, b.length - suf);
    const ops: Array<[' ' | '-' | '+', string]> = a
        .slice(0, pre)
        .map((l) => [' ', l]);
    // A large middle is printed as one block, without the LCS matrix.
    const small = am.length * bm.length < 1e6;
    const lcs = Array.from({ length: small ? am.length + 1 : 0 }, () =>
        new Array<number>(bm.length + 1).fill(0),
    );
    if (small) {
        for (let i = am.length - 1; i >= 0; i--) {
            for (let j = bm.length - 1; j >= 0; j--) {
                lcs[i][j] =
                    am[i] === bm[j]
                        ? lcs[i + 1][j + 1] + 1
                        : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
            }
        }
    }
    let i = 0;
    let j = 0;
    let dels: string[] = [];
    let adds: string[] = [];
    const flush = () => {
        dels.forEach((l) => ops.push(['-', l]));
        adds.forEach((l) => ops.push(['+', l]));
        dels = [];
        adds = [];
    };
    while (i < am.length || j < bm.length) {
        if (i < am.length && j < bm.length && am[i] === bm[j]) {
            flush();
            ops.push([' ', am[i]]);
            i++;
            j++;
        } else if (
            j >= bm.length ||
            (i < am.length && (!small || lcs[i + 1][j] >= lcs[i][j + 1]))
        ) {
            dels.push(am[i++]);
        } else {
            adds.push(bm[j++]);
        }
    }
    flush();
    a.slice(a.length - suf).forEach((l) => ops.push([' ', l]));

    const changed = ops
        .map(([k], idx) => (k === ' ' ? -1 : idx))
        .filter((idx) => idx >= 0);
    if (!changed.length) return '';
    const hunks: Array<[number, number]> = [];
    for (const idx of changed) {
        const last = hunks[hunks.length - 1];
        if (last && idx - last[1] <= 7) last[1] = idx;
        else hunks.push([idx, idx]);
    }
    const out: string[] = [];
    for (const [first, lastIdx] of hunks) {
        const from = Math.max(0, first - 3);
        const to = Math.min(ops.length - 1, lastIdx + 3);
        let oldStart = 1;
        let newStart = 1;
        for (let k = 0; k < from; k++) {
            if (ops[k][0] !== '+') oldStart++;
            if (ops[k][0] !== '-') newStart++;
        }
        const body = ops.slice(from, to + 1);
        const oldCount = body.filter(([k]) => k !== '+').length;
        const newCount = body.filter(([k]) => k !== '-').length;
        out.push(
            `@@ -${oldCount ? oldStart : oldStart - 1},${oldCount} +${newCount ? newStart : newStart - 1},${newCount} @@`,
            ...body.map(([k, l]) => `${k}${l}`),
        );
    }
    return out.join('\n');
}

function mulberry32(seed: number) {
    return () => {
        seed |= 0;
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

type Edit = { at: number; kind: 'replace' | 'delete' | 'insert'; text: string };

function applyEdits(lines: string[], edits: Edit[]): string[] {
    return lines.flatMap((line, idx) => {
        const here = edits.filter((e) => e.at === idx);
        const inserted = here
            .filter((e) => e.kind === 'insert')
            .map((e) => e.text);
        const change = here.find((e) => e.kind !== 'insert');
        if (!change) return [...inserted, line];
        return change.kind === 'delete' ? inserted : [...inserted, change.text];
    });
}

/**
 * Base, a reviewed PR commit, the base branch after a non-conflicting
 * change, and the PR head after merging it and pushing again. Every line is
 * unique, so a text names one line.
 */
function randomHistory(random: () => number) {
    const pick = (n: number) => Math.floor(random() * n);
    const kinds: Edit['kind'][] = ['replace', 'delete', 'insert'];
    const base = Array.from({ length: 24 }, (_, i) => `base ${i}`);
    const edits = (tag: string, avoid: number[], count: number) => {
        const out: Edit[] = [];
        for (let k = 0; out.length < count && k < 50; k++) {
            const at = pick(base.length);
            // git merges edits that leave one unchanged line between them.
            if (avoid.some((x) => Math.abs(x - at) < 2)) continue;
            out.push({
                at,
                kind: kinds[pick(3)],
                text: `${tag} ${out.length}`,
            });
            avoid.push(at);
        }
        return out;
    };
    const touched: number[] = [];
    const prEdits = edits('pr', touched, 1 + pick(3));
    const mainEdits = edits('main', touched, 1 + pick(3));
    const reviewed = applyEdits(base, prEdits);
    const main = applyEdits(base, mainEdits);
    const merged = applyEdits(base, [...prEdits, ...mainEdits]);
    const pushEdits: Edit[] = [];
    const pushCount = 1 + pick(3);
    for (let k = 0; k < pushCount; k++) {
        pushEdits.push({
            at: pick(merged.length),
            kind: kinds[pick(3)],
            text: `push ${k}`,
        });
    }
    const head = applyEdits(merged, pushEdits);
    const reworked = pushEdits
        .filter((e) => e.kind === 'replace')
        .map((e) => merged[e.at]);
    // Lines the PR rewrote from a base line main kept, then the push deleted:
    // the PR diff now deletes the base line outright.
    const rewritten = new Set(
        prEdits
            .filter((e) => e.kind === 'replace' && main.includes(base[e.at]))
            .map((e) => e.text),
    );
    const removedRewrites = pushEdits
        .filter((e) => e.kind === 'delete' && rewritten.has(merged[e.at]))
        .map((e) => merged[e.at]);
    return { base, reviewed, main, head, reworked, removedRewrites };
}

function expectConsistentHeaders(patch: string, context: string) {
    const header = /^@@ -\d+,(\d+) \+\d+,(\d+) @@/;
    let counts: [number, number] | null = null;
    const done = () => {
        if (counts) expect([context, counts]).toEqual([context, [0, 0]]);
    };
    for (const line of patch ? patch.split('\n') : []) {
        const match = line.match(header);
        if (match) {
            done();
            counts = [Number(match[1]), Number(match[2])];
            continue;
        }
        if (!counts) continue;
        if (line.startsWith('-')) counts[0]--;
        else if (line.startsWith('+')) counts[1]--;
        else {
            counts[0]--;
            counts[1]--;
        }
    }
    done();
}
