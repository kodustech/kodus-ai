/**
 * The quote gate and a spec linked by path pattern (#2921). A convention
 * finding may quote a spec file (`openspec/changes/<change>/...`) when the
 * file matches a pattern linked to the agent, belongs to the pull request
 * (changed by it, or named in its title or description), and the quote is in
 * the text `readFile` showed the agent during this review. Everything else
 * the gate refused before stays refused.
 * Fixture domain: an invented refunds service kept spec-driven.
 */
import type { AgentTool } from '@libs/agent-harness/domain/contracts/tool.contract';
import { InMemoryToolRegistry } from '@libs/agent-harness/infrastructure/tools/in-memory-tool-registry';
import {
    ReadFileOutputLog,
    checkConventionQuotes,
    recordReadFileOutputs,
    type SpecCitationSources,
} from '@libs/code-review/infrastructure/agents/core/convention-check';
import type { FinderSuggestion } from '@libs/code-review/infrastructure/agents/core/finder.agent';

const PATTERN = 'openspec/changes/**';
const SPEC = 'openspec/changes/add-refunds/specs/refunds/spec.md';
const OTHER = 'openspec/changes/add-ledger/specs/ledger/spec.md';
const ARCHIVED =
    'openspec/changes/archive/2026-06-10-add-payouts/specs/payouts/spec.md';
const RULE =
    'A rejected refund SHALL respond 422 with the field reasonCode set.';
const SPEC_LINES = [
    '# Delta for Refunds',
    '',
    '## ADDED Requirements',
    '',
    '### Requirement: Rejected refunds',
    '',
    RULE,
    '',
    '#### Scenario: amount above the charge',
    '- WHEN the refund exceeds the charge',
    '- THEN the response is 422 with reasonCode "exceeds_charge"',
    '',
    '### Requirement: Refund window',
    '',
    'A refund SHALL be refused after 30 days from the charge.',
];
const INSTRUCTIONS = 'Check the change against the spec this PR implements.';

/** What readFile returns: each line numbered from `start`. */
const numbered = (lines: string[], start = 1) =>
    lines.map((line, i) => `${start + i}: ${line}`).join('\n');

const finding = (file: string, quote = RULE) =>
    ({
        relevantFile: 'src/refunds/refunds.controller.ts',
        relevantLinesStart: 12,
        relevantLinesEnd: 14,
        suggestionContent: 'The 422 response omits reasonCode.',
        kind: 'convention',
        source: { file, section: 'Rejected refunds', quote },
    }) as unknown as FinderSuggestion;

const readsOf = (
    entries: Array<{ path: string; lines: string[]; start?: number }>,
) => {
    const log = new ReadFileOutputLog();
    for (const e of entries) log.record(e.path, numbered(e.lines, e.start));
    return log;
};

const specs = (
    reads: ReadFileOutputLog,
    pullRequest: Partial<SpecCitationSources['pullRequest']> = {},
): SpecCitationSources => ({
    patterns: [PATTERN],
    reads,
    pullRequest: { files: [SPEC], text: '', ...pullRequest },
});

const neverRead = jest.fn(async () => {
    throw new Error('the gate reads no spec file');
});

const gate = (
    candidates: FinderSuggestion[],
    sources: SpecCitationSources | undefined,
    teamInstructions = INSTRUCTIONS,
) =>
    checkConventionQuotes(
        candidates,
        neverRead,
        [],
        undefined,
        teamInstructions,
        [],
        sources,
    );

describe('quote gate: a spec read during the review', () => {
    afterEach(() => neverRead.mockClear());

    it('passes a quote from a spec the pull request changes and the agent read', async () => {
        const r = await gate(
            [finding(SPEC)],
            specs(readsOf([{ path: SPEC, lines: SPEC_LINES }])),
        );
        expect(r.rejected).toEqual([]);
        expect(r.passed).toHaveLength(1);
        expect(r.passed[0].finding.source?.file).toBe(SPEC);
        expect(r.passed[0].sectionText).toContain(
            '### Requirement: Rejected refunds',
        );
        expect(r.passed[0].sectionText).toContain(RULE);
        expect(r.passed[0].sectionText).not.toContain('Refund window');
        expect(neverRead).not.toHaveBeenCalled();
    });

    it('passes a quote from a spec written with CRLF line endings', async () => {
        const reads = new ReadFileOutputLog();
        reads.record(
            SPEC,
            SPEC_LINES.map((line, i) => `${i + 1}: ${line}`).join('\r\n'),
        );
        const r = await gate([finding(SPEC)], specs(reads));
        expect(r.rejected).toEqual([]);
        expect(r.passed).toHaveLength(1);
        expect(r.passed[0].sectionText).toContain(RULE);
        expect(r.passed[0].sectionText).not.toContain('\r');
    });

    it('passes a spec the description names by its change folder', async () => {
        const r = await gate(
            [finding(SPEC)],
            specs(readsOf([{ path: SPEC, lines: SPEC_LINES }]), {
                files: ['src/refunds/refunds.controller.ts'],
                text: 'Refunds\n\nPhase 2 of openspec/changes/add-refunds.',
            }),
        );
        expect(r.passed).toHaveLength(1);
    });

    it('rejects a spec the agent never read', async () => {
        const r = await gate([finding(SPEC)], specs(readsOf([])));
        expect(r.passed).toEqual([]);
        expect(r.rejected[0].detail).toBe(
            `${SPEC} matches a linked spec but was not read in this run`,
        );
    });

    it('rejects a quote outside the lines the agent read, even though the file holds it', async () => {
        const r = await gate(
            [finding(SPEC)],
            specs(
                readsOf([
                    { path: SPEC, lines: SPEC_LINES.slice(0, 4), start: 1 },
                    { path: SPEC, lines: SPEC_LINES.slice(12), start: 13 },
                ]),
            ),
        );
        expect(r.passed).toEqual([]);
        expect(r.rejected[0].detail).toBe(
            `quote not found in what was read of ${SPEC}`,
        );
    });

    it('passes a quote across two reads that meet', async () => {
        const quote = `${RULE} #### Scenario: amount above the charge`;
        const r = await gate(
            [finding(SPEC, quote)],
            specs(
                readsOf([
                    { path: SPEC, lines: SPEC_LINES.slice(0, 7), start: 1 },
                    { path: SPEC, lines: SPEC_LINES.slice(7), start: 8 },
                ]),
            ),
        );
        expect(r.rejected).toEqual([]);
        expect(r.passed).toHaveLength(1);
    });

    it("rejects another change's spec, read and quoted word for word", async () => {
        const r = await gate(
            [finding(OTHER)],
            specs(readsOf([{ path: OTHER, lines: SPEC_LINES }])),
        );
        expect(r.passed).toEqual([]);
        expect(r.rejected[0].detail).toBe(
            `${OTHER} matches a linked spec but is not part of this pull request`,
        );
    });

    it('rejects an archived spec, read and quoted word for word', async () => {
        const r = await gate(
            [finding(ARCHIVED)],
            specs(readsOf([{ path: ARCHIVED, lines: SPEC_LINES }]), {
                files: [
                    SPEC,
                    'openspec/changes/archive/2026-06-11-add-fees/tasks.md',
                ],
            }),
        );
        expect(r.passed).toEqual([]);
        expect(r.rejected[0].detail).toBe(
            `${ARCHIVED} matches a linked spec but is not part of this pull request`,
        );
    });

    it('keeps refusing a document outside every linked pattern', async () => {
        const notes = 'docs/notes/refunds.md';
        const r = await gate(
            [finding(notes)],
            specs(readsOf([{ path: notes, lines: SPEC_LINES }]), {
                files: [notes],
            }),
        );
        expect(r.passed).toEqual([]);
        expect(r.rejected[0].detail).toBe(
            `${notes} is not a guide linked to this review`,
        );
    });

    it('keeps refusing a code file under the pattern', async () => {
        const code = 'openspec/changes/add-refunds/fixtures.ts';
        const r = await gate(
            [finding(code)],
            specs(readsOf([{ path: code, lines: SPEC_LINES }]), {
                files: [code],
            }),
        );
        expect(r.rejected[0].detail).toBe(
            `${code} is not a guide linked to this review`,
        );
    });

    it('refuses every spec when the agent links none', async () => {
        const r = await gate([finding(SPEC)], undefined);
        expect(r.rejected[0].detail).toBe(
            `${SPEC} is not a guide linked to this review`,
        );
    });

    it("re-points a spec citation whose quote is the agent's instructions", async () => {
        const rule = 'Every refund response names its reasonCode field.';
        const r = await gate(
            [finding(SPEC, rule)],
            specs(readsOf([])),
            `${INSTRUCTIONS}\n${rule}`,
        );
        expect(r.passed).toHaveLength(1);
        expect(r.passed[0].finding.source?.file).toBe('TeamInstructions');
    });

    it('still passes a coding-agent instruction file the review loaded under a spec pattern', async () => {
        const agents = 'openspec/AGENTS.md';
        const rule = 'Refund handlers SHALL log the reasonCode they return.';
        const r = await checkConventionQuotes(
            [finding(agents, rule)],
            neverRead,
            [],
            undefined,
            INSTRUCTIONS,
            [{ path: agents, content: `# Refunds\n\n${rule}\n` }],
            { ...specs(readsOf([])), patterns: ['openspec/**'] },
        );
        expect(r.rejected).toEqual([]);
        expect(r.passed.map((p) => p.finding.source)).toEqual([
            { file: agents, section: 'Rejected refunds', quote: rule },
        ]);
    });
});

describe('recordReadFileOutputs', () => {
    const readFile = (
        result: (input: Record<string, unknown>) => {
            output: string;
            isError?: boolean;
            meta?: Record<string, unknown>;
        },
    ): AgentTool => ({
        name: 'readFile',
        description: 'reads',
        inputSchema: { type: 'object' },
        execute: async (input) => result(input as Record<string, unknown>),
    });
    const ctx = {} as never;

    const run = async (
        tool: AgentTool,
        inputs: Array<Record<string, unknown>>,
    ) => {
        const log = new ReadFileOutputLog();
        const registry = recordReadFileOutputs(
            new InMemoryToolRegistry([tool]),
            log,
        );
        for (const input of inputs) {
            await registry.get('readFile')!.execute(input, ctx);
        }
        return log;
    };

    it('records what readFile showed, without its line numbers', async () => {
        const log = await run(
            readFile(() => ({ output: numbered(SPEC_LINES.slice(4, 7), 5) })),
            [{ path: `./${SPEC}`, startLine: 5, endLine: 7 }],
        );
        expect(log.textsOf(SPEC)).toEqual([SPEC_LINES.slice(4, 7).join('\n')]);
    });

    it('takes the path from file or filePath too', async () => {
        const log = await run(
            readFile(() => ({ output: numbered(['a line of the spec']) })),
            [{ filePath: SPEC }],
        );
        expect(log.textsOf(SPEC)).toEqual(['a line of the spec']);
    });

    it.each([
        [
            'a read of a linked repository',
            { path: SPEC, repo: 'acme/specs' },
            { output: numbered(SPEC_LINES) },
        ],
        [
            'a failed read',
            { path: SPEC },
            { output: 'Error: not found', isError: true },
        ],
        [
            'an error answered as text',
            { path: SPEC },
            { output: `readFile: ${SPEC} is empty (0 bytes).` },
        ],
        [
            'an outline',
            { path: SPEC },
            {
                output: `Outline of ${SPEC}\n1: # Delta`,
                meta: { outlineFirst: true },
            },
        ],
    ])('records nothing for %s', async (_what, input, result) => {
        const log = await run(
            readFile(() => result),
            [input],
        );
        expect(log.textsOf(SPEC)).toEqual([]);
    });

    it('leaves every other tool alone', async () => {
        const grep: AgentTool = {
            name: 'grep',
            description: 'search',
            inputSchema: { type: 'object' },
            execute: async () => ({ output: `${SPEC}:7:${RULE}` }),
        };
        const log = new ReadFileOutputLog();
        const registry = recordReadFileOutputs(
            new InMemoryToolRegistry([grep]),
            log,
        );
        expect(registry.get('grep')).toBe(grep);
        await registry.get('grep')!.execute({ pattern: 'SHALL' }, ctx);
        expect(log.textsOf(SPEC)).toEqual([]);
    });
});
