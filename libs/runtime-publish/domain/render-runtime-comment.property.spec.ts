import fc from 'fast-check';

import type { RuntimeRunReport } from '@libs/runtime/run';

import {
    code,
    codeExcerpt,
    hasCommentMarker,
    renderBareCheckOutput,
    renderCheckOutput,
    renderProgressComment,
    renderReportComment,
    renderUndeliveredReportComment,
    RUNTIME_COMMENT_MARKER,
    runtimeLinks,
    withCommentMarker,
} from './render-runtime-comment';

// Text from the Runtime, the app under test and the model is untrusted: whatever it holds, the comment and the
// check stay well formed markdown, carry the comment marker once, and put no active markup, link, mention or hidden
// character on the PR. The oracle is read off the output only: what is left outside the code spans and fences.

const RUN = '0b9f4c1e-8d2a-4f6b-9a3c-1e2d3f4a5b6c';
const links = runtimeLinks('https://app.kodus.test/', {
    runId: RUN,
    repositoryId: 'repo-1',
});

const HOSTILE = [
    '@everyone',
    '@here',
    '</details>',
    '<details>',
    '</summary>',
    '<img src=x onerror=alert(1)>',
    '<script>alert(1)</script>',
    RUNTIME_COMMENT_MARKER,
    '<!--',
    '-->',
    '[x](http://evil.example)',
    '![i](http://evil.example/a.png)',
    'http://evil.example',
    '\u202e',
    '\u200b',
    '\u2066',
    '#123',
    '`',
    '``',
    '```',
    '````',
    '|',
    '\\|',
    '\\',
    '\n',
    '\r\n',
    '\n---\n',
    '\n- [ ] ',
    '\n> ',
    '*',
    '_',
    '~~',
    '&lt;',
    '$(id)',
    '{{x}}',
];

const hostileText = (max: number): fc.Arbitrary<string> =>
    fc
        .array(
            fc.oneof(
                { weight: 3, arbitrary: fc.constantFrom(...HOSTILE) },
                {
                    weight: 2,
                    arbitrary: fc.string({
                        unit: 'grapheme',
                        maxLength: 12,
                        // size: 'max' belongs on the arbitrary (fc.assert ignores it). fc.sample, 2000 draws: default size stops near 12 items ([1,40] -> 12), 'max' reaches the bound ([1,40] -> 40).
                        size: 'max',
                    }),
                },
                {
                    weight: 1,
                    arbitrary: fc.stringMatching(/^[a-zA-Z0-9 ._/-]{1,10}$/),
                },
            ),
            { minLength: 1, maxLength: 12, size: 'max' },
        )
        .map((parts) => parts.join(''))
        .map((s) => (s.length > max ? s.slice(0, max) : s) || 'x');

const oneLine = (s: string) => s.replace(/[\r\n]/g, ' ') || 'x';

/** A finding with every free-text field of a path filled with hostile text, inside a report of the given state. */
const reportArb: fc.Arbitrary<RuntimeRunReport> = fc
    .record({
        entryPoint: hostileText(100).map((t) => `ENTRYPOINT_MARK ${t}`),
        probeId: hostileText(120),
        exercised: hostileText(200),
        via: hostileText(120),
        scenario: hostileText(160),
        differing: hostileText(100),
        leafPath: hostileText(200),
        leafBase: hostileText(150),
        leafPr: hostileText(150),
        replayPath: hostileText(400),
        replayBody: hostileText(400),
        uncoveredEntry: hostileText(100).map((t) => `UNCOVERED_MARK ${t}`),
        blockerName: hostileText(60),
        host: hostileText(120),
        bootLine: hostileText(300).map(oneLine),
        noEffect: hostileText(200),
        state: fc.constantFrom(
            'regression',
            'no_regressions',
            'partly_tested',
            'could_not_boot',
            'nothing_to_test',
        ),
        basePr: fc.constantFrom(
            [{ status: 200 }, { status: 500 }],
            [{ status: 200 }, { status: 404 }],
            [{ status: 200 }, { transport: 'lost' }],
            [{ exitCode: 0 }, { exitCode: 1 }],
        ),
    })
    .map((f) => {
        const [base, pr] = f.basePr as [never, never];
        return {
            state: f.state,
            verdictState: f.state,
            headSha: 'a'.repeat(40),
            requestedAt: '2026-10-31T14:00:00.000Z',
            trigger: 'pull_request',
            paths: ['regression', 'no_regressions', 'partly_tested'].includes(
                f.state,
            )
                ? [
                      {
                          entryPoint: f.entryPoint,
                          probeId: f.probeId,
                          exercised: f.exercised,
                          via: f.via,
                          scenario: f.scenario,
                          verdict:
                              f.state === 'regression'
                                  ? 'finding'
                                  : 'not_reproduced',
                          ...(f.state === 'regression'
                              ? {
                                    findingKind: 'behavior_change',
                                    intent: 'unintended',
                                }
                              : {}),
                          base,
                          pr,
                          differingFields: [f.differing],
                          suggestionId: 'SUGGESTION_INTERNAL_ID',
                          replay: {
                              requests: [
                                  {
                                      method: 'POST',
                                      path: f.replayPath,
                                      body: f.replayBody,
                                  },
                              ],
                          },
                          leafChanges: {
                              undescribed: [
                                  {
                                      path: f.leafPath,
                                      kind: 'changed',
                                      base: f.leafBase,
                                      pr: f.leafPr,
                                  },
                              ],
                              undescribedCount: 1,
                              describedCount: 0,
                              mentions: [f.leafPath],
                          },
                      },
                  ]
                : [],
            uncovered:
                f.state === 'partly_tested'
                    ? [
                          {
                              entryPoint: f.uncoveredEntry,
                              reason: 'blocker',
                              blocker: {
                                  kind: 'missing_env',
                                  name: f.blockerName,
                              },
                          },
                      ]
                    : [],
            blockedOutbound: [{ host: f.host }],
            ...(f.state === 'could_not_boot'
                ? { bootError: { side: 'pr', line: f.bootLine } }
                : {}),
            ...(f.state === 'nothing_to_test'
                ? { noRuntimeEffect: [f.noEffect] }
                : {}),
        } as unknown as RuntimeRunReport;
    });

const BIDI =
    /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/;

/** What is left of a body once its code spans and four-backtick fences are taken out. */
function outsideCode(body: string): string {
    return body.replace(/````[\s\S]*?````/g, '').replace(/`[^`\n]*`/g, '');
}

const count = (s: string, needle: string) => s.split(needle).length - 1;

/** The checks every piece of text that reaches the PR passes. */
function wellFormed(text: string, what: string): string[] {
    const problems: string[] = [];
    const outside = outsideCode(text);
    if (count(outside, '<details>') !== count(outside, '</details>'))
        problems.push(`${what}: <details> unbalanced`);
    if (count(outside, '<summary>') !== count(outside, '</summary>'))
        problems.push(`${what}: <summary> unbalanced`);
    if (count(text, '````') % 2 !== 0)
        problems.push(`${what}: a four-backtick fence is left open`);
    if (BIDI.test(text.replace(/\u200d/g, '')))
        problems.push(`${what}: a hidden or bidi character reaches the PR`);
    for (const active of [
        '@everyone',
        '@here',
        '<script',
        '<img',
        'evil.example',
        RUNTIME_COMMENT_MARKER,
        '$(id)',
    ]) {
        if (outside.includes(active))
            problems.push(`${what}: ${active} is live outside a code span`);
    }
    return problems;
}

const RUNS = { numRuns: 1500 };

describe('what reaches the PR from untrusted text', () => {
    it('keeps a code span on one line with no backtick inside it, whatever the text', async () => {
        await fc.assert(
            fc.property(hostileText(400), (text) => {
                for (const span of [code(text), codeExcerpt(text)]) {
                    if (!/^`[^`\n\r]*`$/.test(span)) return false;
                    if (
                        span.length > 122 ||
                        BIDI.test(span) ||
                        span.includes('<!--')
                    )
                        return false;
                }
                return true;
            }),
            RUNS,
        );
    });

    it('renders the report comment well formed and with the marker once, whatever its text and platform', async () => {
        await fc.assert(
            fc.property(reportArb, fc.boolean(), (report, collapsible) => {
                const body = withCommentMarker(
                    renderReportComment(report, links, { collapsible }),
                );
                expect(
                    wellFormed(
                        body.replace(RUNTIME_COMMENT_MARKER, ''),
                        'report comment',
                    ),
                ).toEqual([]);
                expect(count(body, RUNTIME_COMMENT_MARKER)).toBe(1);
                expect(hasCommentMarker(body)).toBe(true);
            }),
            RUNS,
        );
    });

    it('renders the check output well formed whatever its text', async () => {
        await fc.assert(
            fc.property(reportArb, (report) => {
                const out = renderCheckOutput(report, links);
                return (
                    wellFormed(`${out.title}\n${out.summary}`, 'check')
                        .length === 0
                );
            }),
            RUNS,
        );
    });

    it('renders the notice that stands in for an undeliverable report well formed', async () => {
        await fc.assert(
            fc.property(
                reportArb,
                (report) =>
                    wellFormed(
                        withCommentMarker(
                            renderUndeliveredReportComment(report, links),
                        ).replace(RUNTIME_COMMENT_MARKER, ''),
                        'undelivered',
                    ).length === 0,
            ),
            RUNS,
        );
    });

    it("never shows an id the product keeps for itself, or the Runtime's own check wording", async () => {
        await fc.assert(
            fc.property(reportArb, (report) => {
                const body = renderReportComment(report, links, {
                    collapsible: true,
                });
                const check = renderCheckOutput(report, links);
                // The Runtime's own wording rides on the check; the renderer must not read it.
                const runtimeCheck = {
                    status: 'completed' as const,
                    conclusion: 'action_required' as const,
                    title: 'RUNTIME_TITLE_SENTINEL',
                    summary: 'RUNTIME_SUMMARY_SENTINEL',
                };
                const bare = renderBareCheckOutput(runtimeCheck, links);
                return [
                    body,
                    check.title,
                    check.summary,
                    bare.title,
                    bare.summary,
                ].every(
                    (t) =>
                        !t.includes('SUGGESTION_INTERNAL_ID') &&
                        !t.includes('RUNTIME_TITLE_SENTINEL') &&
                        !t.includes('RUNTIME_SUMMARY_SENTINEL'),
                );
            }),
            RUNS,
        );
    });

    it('names no entry point in the check summary of a partly tested Run', async () => {
        await fc.assert(
            fc.property(
                reportArb.filter((r) => r.state === 'partly_tested'),
                (report) => {
                    const { summary } = renderCheckOutput(report, links);
                    return (
                        !summary.includes(
                            report.paths[0].entryPoint.slice(0, 40),
                        ) &&
                        !summary.includes(
                            report.uncovered[0].entryPoint.slice(0, 40),
                        )
                    );
                },
            ),
            RUNS,
        );
    });

    it('a host the egress proxy denied is shown inside a code span, like every other string from the Runtime', () => {
        const report = {
            state: 'partly_tested',
            verdictState: 'partly_tested',
            headSha: 'a'.repeat(40),
            requestedAt: '2026-10-31T14:00:00.000Z',
            paths: [],
            uncovered: [],
            blockedOutbound: [],
            prEgressDenied: { hosts: ['@everyone', '<img src=x>'] },
        } as unknown as RuntimeRunReport;
        const check = renderCheckOutput(report, links);
        const comment = renderReportComment(report, links, {
            collapsible: true,
        });
        expect(wellFormed(`${check.title}\n${check.summary}`, 'check')).toEqual(
            [],
        );
        expect(wellFormed(comment, 'comment')).toEqual([]);
    });

    it('writes the progress comment from structured fields only', () => {
        for (const phase of [
            'queued',
            'booting',
            'applying',
            'testing',
            'reporting',
        ] as const) {
            expect(
                wellFormed(
                    renderProgressComment(
                        {
                            phase,
                            requestedAt: '2026-10-31T14:00:00.000Z',
                            startedAt: '2026-10-31T14:00:00.000Z',
                        },
                        links,
                    ),
                    phase,
                ),
            ).toEqual([]);
        }
    });
});
