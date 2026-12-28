/**
 * code-review (domain) — the deterministic gate for convention findings.
 *
 * A convention finding claims the change breaks a rule from a team guide and
 * quotes that rule (`source.quote` from `source.file`). Before any model judges
 * it, the quote must exist in the guide as it stands on the PR's TARGET branch:
 * a quote the model paraphrased or invented is dropped here with reason
 * `quote-not-found`, and the guide section that holds a real quote is handed
 * to the convention verifier.
 *
 * A spec linked by path pattern (`openspec/changes/**`) is the exception: its
 * file belongs to the pull request, so its quote is checked against what
 * readFile showed the agent in this review, not against the target branch.
 *
 * An ast-grep match is its own proof: a finding that cites an ast-grep rule and
 * whose file the run's ast-grep calls actually matched skips both this gate and
 * the model verify. A finding that cites ast-grep without such a match is not
 * proven and fails this gate.
 */
import type {
    AgentTool,
    ToolRegistry,
} from '@libs/agent-harness/domain/contracts/tool.contract';
import { InMemoryToolRegistry } from '@libs/agent-harness/infrastructure/tools/in-memory-tool-registry';
import type { RemoteCommands } from '@libs/code-review/infrastructure/adapters/services/collectCrossFileContexts.service';
import type { FinderSuggestion } from '@libs/code-review/infrastructure/agents/core/finder.agent';
import type { BaseBranchReader } from '@libs/code-review/infrastructure/agents/knowledge/base-branch-reader';
import {
    matchingSpecPattern,
    specBelongsToPullRequest,
} from '@libs/code-review/infrastructure/agents/knowledge/spec-pattern';
import { isIdeRuleSource } from '@libs/common/utils/kody-rules/file-patterns';
import { parseKnowledgeSourcePath } from '@libs/core/infrastructure/config/types/general/codeReview.type';

/** Reads a guide file as it is on the PR's target branch. `null` when the
 *  file does not exist there (or cannot be read). */
export type GuideFileReader = (file: string) => Promise<string | null>;

/** Lists the files under a directory on the PR's target branch; rejects
 *  when the listing itself fails. */
export type GuideDirLister = (dir: string) => Promise<string[]>;

/** Skill files a rule can be quoted from: prose, not scripts or data. */
const SKILL_TEXT_FILE = /\.(md|mdx|markdown|txt)$/i;
/** Files a team writes rules in: prose, whatever the location. */
const DOC_FILE = /\.(md|mdc|mdx|markdown|txt|rst|adoc)$/i;
/** Files a missing quote is looked up in, per cited skill: one `git show`
 *  each, so a reference-heavy skill cannot turn one finding into hundreds. */
const MAX_SKILL_FALLBACK_FILES = 40;

export const QUOTE_NOT_FOUND = 'quote-not-found' as const;

/** Name of the structural-search tool whose matches count as proof. */
export const AST_GREP_TOOL_NAME = 'astGrep' as const;

/** `source.file` of a finding backed by an ast-grep rule: `ast-grep:<ruleId>`
 *  (or `<dir>/sgconfig.yml#<ruleId>`). */
export const AST_GREP_SOURCE_PREFIX = 'ast-grep:' as const;

/** A quote shorter than this (after normalization) matches too easily to
 *  prove anything ("use", "must"). */
export const MIN_QUOTE_LENGTH = 12;

/** Cap on the guide section handed to the convention verifier. */
const MAX_SECTION_CHARS = 6000;

export interface ConventionCheckPassed {
    finding: FinderSuggestion;
    /** The guide section that holds the quote (heading to next heading),
     *  capped — the convention verifier judges the finding against it. */
    sectionText: string;
}

export interface ConventionCheckRejected {
    finding: FinderSuggestion;
    reason: typeof QUOTE_NOT_FOUND;
    detail: string;
}

export interface ConventionCheckResult {
    passed: ConventionCheckPassed[];
    rejected: ConventionCheckRejected[];
}

/** Whitespace-normalized form used to compare a quote with its guide. Also
 *  folds typographic quotes and drops markdown emphasis/code marks, applied to
 *  BOTH sides, so `**must**` in the guide matches "must" in the quote. */
export function normalizeQuoteText(text: string): string {
    return (text ?? '')
        .normalize('NFKC')
        .replace(/[‘’]/g, "'")
        .replace(/[“”]/g, '"')
        .replace(/[*`]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Whether normalized `text` holds the normalized `needle`. A quote the model
 *  shortened with "..." holds when each part is there, in order, and each
 *  part is long enough to identify a rule on its own. */
function holdsQuote(text: string, needle: string): boolean {
    const parts = needle
        .split(/\s*\.{3}\s*/)
        .map((part) => part.trim())
        .filter(Boolean);
    if (parts.length <= 1) return text.includes(needle);
    if (parts.some((part) => part.length < MIN_QUOTE_LENGTH)) return false;
    let from = 0;
    for (const part of parts) {
        const at = text.indexOf(part, from);
        if (at < 0) return false;
        from = at + part.length;
    }
    return true;
}

/** The section of `content` that contains `quote`, or null when the quote is
 *  not in the file. Sections are split at markdown headings; a file without
 *  headings is one section. */
export function findQuoteSection(
    content: string,
    quote: string,
): string | null {
    const needle = normalizeQuoteText(quote);
    if (!needle || !holdsQuote(normalizeQuoteText(content), needle)) {
        return null;
    }
    const sections: string[] = [];
    let current: string[] = [];
    for (const line of content.split(/\r?\n/)) {
        if (/^#{1,6}\s/.test(line) && current.length > 0) {
            sections.push(current.join('\n'));
            current = [];
        }
        current.push(line);
    }
    sections.push(current.join('\n'));
    const hit = sections.find((s) => holdsQuote(normalizeQuoteText(s), needle));
    // The quote spans a heading boundary: the whole file holds it.
    const section = (hit ?? content).trim();
    return section.length > MAX_SECTION_CHARS
        ? section.slice(0, MAX_SECTION_CHARS)
        : section;
}

/** The ast-grep rule id a finding cites as its source, if any. */
export function astGrepRuleIdOf(finding: FinderSuggestion): string | null {
    const file = finding.source?.file?.trim() ?? '';
    if (file.startsWith(AST_GREP_SOURCE_PREFIX)) {
        return file.slice(AST_GREP_SOURCE_PREFIX.length).trim() || null;
    }
    const m = /(?:^|\/)sgconfig\.ya?ml#(.+)$/.exec(file);
    return m ? m[1].trim() || null : null;
}

/** Output of every successful ast-grep call made during one review — the
 *  proof a cited rule matched a file. Recorded at the tool itself, because a
 *  run's steps keep tool inputs, not outputs. */
export class AstGrepOutputLog {
    private readonly entries: string[] = [];

    record(output: string): void {
        if (output) this.entries.push(output);
    }

    get outputs(): readonly string[] {
        return this.entries;
    }
}

/** The same registry, with the ast-grep tool (when present) recording its
 *  successful outputs into `log`. Every other tool is untouched. */
export function recordAstGrepOutputs(
    registry: ToolRegistry,
    log: AstGrepOutputLog,
): ToolRegistry {
    if (!registry.get(AST_GREP_TOOL_NAME)) return registry;
    return new InMemoryToolRegistry(
        registry.list().map((tool): AgentTool =>
            tool.name !== AST_GREP_TOOL_NAME
                ? tool
                : {
                      ...tool,
                      execute: async (input, ctx) => {
                          const result = await tool.execute(input, ctx);
                          if (!result.isError) log.record(result.output);
                          return result;
                      },
                  },
        ),
    );
}

/** Name of the tool whose successful outputs make a spec quotable. */
export const READ_FILE_TOOL_NAME = 'readFile' as const;

/** One line of readFile's output: `<line number>: <text>`. */
const READ_FILE_LINE = /^(\d+): ?(.*)$/;

/**
 * What readFile showed the agent during one review, per file of the reviewed
 * repository, as numbered lines. A spec is quoted from this text, never from
 * the file read again: a quote outside the lines the agent saw is not proof
 * it read the rule.
 */
export class ReadFileOutputLog {
    private readonly files = new Map<string, Map<number, string>>();

    record(path: string, output: string): void {
        const file = stripLeading(path);
        if (!file || !output) return;
        const lines = new Map<number, string>();
        // A file with CRLF endings keeps its `\r` through readFile.
        for (const line of output.split(/\r?\n/)) {
            const m = READ_FILE_LINE.exec(line);
            if (m) lines.set(Number(m[1]), m[2]);
        }
        if (!lines.size) return;
        const seen = this.files.get(file) ?? new Map<number, string>();
        for (const [n, text] of lines) seen.set(n, text);
        this.files.set(file, seen);
    }

    /** The text seen of `path`, one entry per run of consecutive lines, in
     *  file order. Empty when the agent never read it. */
    textsOf(path: string): string[] {
        const seen = this.files.get(stripLeading(path));
        if (!seen) return [];
        const numbers = [...seen.keys()].sort((a, b) => a - b);
        const blocks: string[][] = [];
        let previous = Number.NaN;
        for (const n of numbers) {
            if (n !== previous + 1) blocks.push([]);
            blocks[blocks.length - 1].push(seen.get(n)!);
            previous = n;
        }
        return blocks.map((block) => block.join('\n'));
    }
}

/** The same registry, with readFile (when present) recording what each
 *  successful read of the reviewed repository showed into `log`. A read of a
 *  linked repository (`repo`), an error and an outline record nothing. Every
 *  other tool is untouched. */
export function recordReadFileOutputs(
    registry: ToolRegistry,
    log: ReadFileOutputLog,
): ToolRegistry {
    if (!registry.get(READ_FILE_TOOL_NAME)) return registry;
    return new InMemoryToolRegistry(
        registry.list().map((tool): AgentTool =>
            tool.name !== READ_FILE_TOOL_NAME
                ? tool
                : {
                      ...tool,
                      execute: async (input, ctx) => {
                          const result = await tool.execute(input, ctx);
                          const args = (input ?? {}) as Record<string, unknown>;
                          const path =
                              args.path ?? args.filePath ?? args.file ?? '';
                          if (
                              !result.isError &&
                              !result.meta?.outlineFirst &&
                              !args.repo &&
                              typeof path === 'string'
                          ) {
                              log.record(path, result.output);
                          }
                          return result;
                      },
                  },
        ),
    );
}

/** A spec quotable in this review (#2921): the patterns linked to the agent,
 *  what readFile showed it, and the pull request a spec must belong to. */
export interface SpecCitationSources {
    patterns: readonly string[];
    reads: Pick<ReadFileOutputLog, 'textsOf'>;
    pullRequest: {
        /** Every file the pull request changes, ignored ones included. */
        files: readonly string[];
        /** Its title and description. */
        text: string;
    };
}

/** One match line of the astGrep tool output: `file:line:column [rule] ...`. */
const AST_GREP_MATCH_LINE = /^(.+):(\d+):\d+ \[([^\]]+)\]/;

/** True when the finding cites an ast-grep rule AND an ast-grep call in this
 *  run returned a match of that exact rule in the finding's exact file, on
 *  the finding's lines when it has them. The model cannot claim proof it did
 *  not get from the tool. */
export function isProvenByAstGrep(
    finding: FinderSuggestion,
    astGrepOutputs: readonly string[],
): boolean {
    const ruleId = astGrepRuleIdOf(finding);
    const file = stripLeading(finding.relevantFile);
    if (!ruleId || !file) return false;
    const start = Number(finding.relevantLinesStart) || 0;
    const end = Math.max(start, Number(finding.relevantLinesEnd) || start);
    return astGrepOutputs.some((output) =>
        output.split('\n').some((line) => {
            const m = AST_GREP_MATCH_LINE.exec(line);
            if (!m || m[3] !== ruleId || stripLeading(m[1]) !== file) {
                return false;
            }
            const matchLine = Number(m[2]);
            return start === 0 || (matchLine >= start && matchLine <= end);
        }),
    );
}

/**
 * The linked guide a citation means, spelled as it was linked. A guide of
 * another repository is linked as `owner/repo:path`, and models cite it
 * loosely: `repo/path`, `owner/repo/path` or the bare `path`. Each of those
 * is accepted when it names exactly one linked guide (or a file inside one
 * linked skill); an ambiguous or unknown citation is returned unchanged, and
 * the gate then rejects it as before. Only linked guides are ever produced,
 * so no other file becomes quotable.
 */
export function canonicalGuideCitation(
    file: string,
    guideFiles: readonly string[],
): string {
    const f = stripLeading(file);
    if (!f || isLinkedGuide(f, guideFiles)) return f;
    const matches = new Set<string>();
    for (const raw of guideFiles) {
        const g = stripLeading(raw);
        const at = g.indexOf(':');
        if (at <= 0) continue;
        const repository = g.slice(0, at);
        const inner = g.slice(at + 1);
        const root = /(^|\/)SKILL\.md$/i.test(inner)
            ? inner.replace(/\/?SKILL\.md$/i, '')
            : inner;
        const repoName = repository.split('/').pop() ?? repository;
        for (const prefix of ['', `${repoName}/`, `${repository}/`]) {
            const alias = `${prefix}${root}`;
            if (f === `${prefix}${inner}` || f === alias) {
                matches.add(g);
            } else if (root !== inner && f.startsWith(`${alias}/`)) {
                // A file beside a linked SKILL.md.
                matches.add(
                    `${repository}:${root}/${f.slice(alias.length + 1)}`,
                );
            }
        }
    }
    return matches.size === 1 ? [...matches][0] : f;
}

/** Is `file` one of the linked guides (or inside a linked skill/directory)? */
export function isLinkedGuide(
    file: string,
    guideFiles: readonly string[],
): boolean {
    const f = stripLeading(file);
    return guideFiles.some((raw) => {
        const g = stripLeading(raw);
        if (!g) return false;
        if (f === g) return true;
        // A skill is linked by its SKILL.md; its reference files sit beside it.
        const dir = /(^|\/)SKILL\.md$/i.test(g)
            ? g.replace(/\/?SKILL\.md$/i, '')
            : g.replace(/\/+$/, '');
        return dir.length > 0 && f.startsWith(`${dir}/`);
    });
}

/**
 * The quote gate. Every candidate is a convention finding; each either passes
 * with its guide section or is rejected with `quote-not-found` and a detail
 * saying why. Never throws: a guide that cannot be read rejects the finding
 * (an unprovable quote is not published).
 *
 * `guideFiles` are the only quotable files: the guides linked to this agent.
 * A sentence from an arbitrary repository file is not a team rule, and an
 * agent with no guide linked quotes only its own instructions.
 *
 * A large skill keeps its rules in files beside SKILL.md (`rules/`,
 * `references/`), and the agent tends to cite the skill rather than the file
 * it read the rule from. With `listGuideDir`, a quote missing from a cited
 * SKILL.md is looked up in that same skill's text files, and the finding is
 * re-pointed at the file that holds it. Other skills and repository files
 * never count, except `instructionFiles`: the coding-agent instruction files
 * (CLAUDE.md, AGENTS.md, ...) the review loaded from the target branch for
 * this PR, which the agent read as they are here, and `specs`: a document
 * under a spec pattern linked to the agent, when it belongs to this pull
 * request and the quote is in what readFile showed the agent of it.
 */
export async function checkConventionQuotes(
    candidates: readonly FinderSuggestion[],
    readGuide: GuideFileReader,
    guideFiles: readonly string[] = [],
    listGuideDir?: GuideDirLister,
    teamInstructions?: string,
    instructionFiles: ReadonlyArray<{ path: string; content: string }> = [],
    specs?: SpecCitationSources,
): Promise<ConventionCheckResult> {
    const passed: ConventionCheckPassed[] = [];
    const rejected: ConventionCheckRejected[] = [];
    const cache = new Map<string, Promise<string | null>>();
    const read = (file: string) => {
        if (!cache.has(file)) {
            cache.set(
                file,
                readGuide(file).catch(() => null),
            );
        }
        return cache.get(file)!;
    };
    const reject = (finding: FinderSuggestion, detail: string) =>
        rejected.push({ finding, reason: QUOTE_NOT_FOUND, detail });
    const instructionByPath = new Map(
        instructionFiles.map((f) => [stripLeading(f.path), f]),
    );

    for (const cited of candidates) {
        const file = canonicalGuideCitation(
            cited.source?.file ?? '',
            guideFiles,
        );
        // The finding names the guide as it was linked from here on, so the
        // comment cites the repository the rule came from.
        const finding =
            cited.source && file && file !== stripLeading(cited.source.file)
                ? { ...cited, source: { ...cited.source, file } }
                : cited;
        const quote = finding.source?.quote ?? '';
        // No source at all from an agent that has instructions: its rules
        // live there, so the verifier judges it against them rather than the
        // finding being lost to a citation the model left out.
        if (!file && !quote.trim() && teamInstructions?.trim()) {
            passed.push({
                finding: {
                    ...finding,
                    source: {
                        file: 'TeamInstructions',
                        section: '',
                        quote: '',
                    },
                },
                sectionText: teamInstructions,
            });
            continue;
        }
        if (!file || !quote.trim()) {
            reject(finding, 'convention finding without source file or quote');
            continue;
        }
        if (astGrepRuleIdOf(finding)) {
            reject(finding, 'cites an ast-grep rule this run never matched');
            continue;
        }
        if (normalizeQuoteText(quote).length < MIN_QUOTE_LENGTH) {
            reject(finding, 'quote too short to identify a rule');
            continue;
        }
        // A rule the team wrote in the agent's own instructions, not in a
        // repository file: the instructions are the text to quote from.
        if (isTeamInstructionsSource(file)) {
            const text = teamInstructions ?? '';
            if (text.trim() && findQuoteSection(text, quote) != null) {
                passed.push({ finding, sectionText: text });
            } else {
                reject(finding, "quote not found in the agent's instructions");
            }
            continue;
        }
        // The model quotes the agent's instructions but names the file it
        // reviewed as the source. The quote is still the team's rule, so the
        // finding is re-pointed at the instructions instead of being lost to a
        // wrong file name; the file is only tried when the quote is not there.
        const instructionsSection = teamInstructions?.trim()
            ? findQuoteSection(teamInstructions, quote)
            : null;
        const passFromInstructions = () => {
            if (instructionsSection == null) {
                return false;
            }
            passed.push({
                finding: {
                    ...finding,
                    source: { file: 'TeamInstructions', section: '', quote },
                },
                sectionText: teamInstructions!,
            });
            return true;
        };
        if (!isLinkedGuide(file, guideFiles)) {
            const pattern = specs
                ? matchingSpecPattern(file, specs.patterns)
                : undefined;
            const instruction = instructionByPath.get(file);
            if (specs && pattern) {
                const spec = specSection(file, pattern, quote, specs);
                if ('sectionText' in spec) {
                    passed.push({ finding, sectionText: spec.sectionText });
                    continue;
                }
                // A coding-agent instruction file the review loaded stays
                // quotable as one, whatever spec pattern its path matches.
                if (!instruction) {
                    if (!passFromInstructions()) {
                        reject(finding, spec.rejected);
                    }
                    continue;
                }
            }
            const instructionSection = instruction
                ? findQuoteSection(instruction.content, quote)
                : null;
            if (instructionSection != null) {
                // Named as the review loaded it, so the comment cites that file.
                passed.push({
                    finding: {
                        ...finding,
                        source: { ...finding.source!, file },
                    },
                    sectionText: instructionSection,
                });
            } else if (!passFromInstructions()) {
                reject(
                    finding,
                    instruction
                        ? `quote not found in ${file}`
                        : `${file} is not a guide linked to this review`,
                );
            }
            continue;
        }
        const content = await read(file);
        if (content == null) {
            if (!passFromInstructions()) {
                reject(finding, `${file} not found on the target branch`);
            }
            continue;
        }
        const sectionText = findQuoteSection(content, quote);
        if (sectionText != null) {
            passed.push({ finding, sectionText });
            continue;
        }
        let inSkill: { file: string; sectionText: string } | null;
        try {
            inSkill = await findInSkillFiles(file, quote, read, listGuideDir);
        } catch {
            // The skill's other files could not be listed: the quote may be
            // in one of them, so the finding is not called a misquote.
            if (!passFromInstructions()) {
                reject(
                    finding,
                    `could not list the files of ${file}'s skill on the target branch`,
                );
            }
            continue;
        }
        if (inSkill) {
            passed.push({
                finding: {
                    ...finding,
                    source: { ...finding.source!, file: inSkill.file },
                },
                sectionText: inSkill.sectionText,
            });
            continue;
        }
        if (passFromInstructions()) {
            continue;
        }
        reject(finding, `quote not found in ${file} on the target branch`);
    }
    return { passed, rejected };
}

/** The section of a spec that holds `quote`, or why the spec is not a
 *  source: it must belong to this pull request, have been read in this
 *  review, and hold the quote in the lines the agent was shown. */
function specSection(
    file: string,
    pattern: string,
    quote: string,
    specs: SpecCitationSources,
): { sectionText: string } | { rejected: string } {
    if (!specBelongsToPullRequest(file, pattern, specs.pullRequest)) {
        return {
            rejected: `${file} matches a linked spec but is not part of this pull request`,
        };
    }
    const seen = specs.reads.textsOf(file);
    if (!seen.length) {
        return {
            rejected: `${file} matches a linked spec but was not read in this run`,
        };
    }
    for (const text of seen) {
        const sectionText = findQuoteSection(text, quote);
        if (sectionText != null) return { sectionText };
    }
    return { rejected: `quote not found in what was read of ${file}` };
}

/** A convention finding whose source names a tool (a CLI such as `jscpd`)
 *  instead of a document: what it cites is the tool's output, not a rule the
 *  team wrote, so there is no quote to check. It is a finding about the code
 *  and is checked as one. A linked guide without an extension (`CONTRIBUTING`)
 *  is a document, not a tool. */
export function isToolSource(
    finding: FinderSuggestion,
    guideFiles: readonly string[] = [],
): boolean {
    const file = (finding.source?.file ?? '').trim();
    return (
        /^[A-Za-z0-9_-]+$/.test(file) &&
        !isTeamInstructionsSource(file) &&
        !isLinkedGuide(file, guideFiles) &&
        astGrepRuleIdOf(finding) == null
    );
}

/**
 * A convention finding whose source is a file of the repository's code: the
 * quote is a line of code shown as the pattern to follow, not a rule the team
 * wrote, so the quote gate would drop it as "not a guide linked to this
 * review". It is a finding about the code and is checked as one, by the
 * verifier. A document (linked or not), an agent or Kody rule file, a linked
 * guide and the agent's instructions stay on the quote gate; so does a quote
 * found in the instructions, which the gate re-points at them.
 */
export function isCodeFileSource(
    finding: FinderSuggestion,
    guideFiles: readonly string[] = [],
    teamInstructions?: string,
): boolean {
    const file = stripLeading((finding.source?.file ?? '').trim());
    const quote = finding.source?.quote ?? '';
    return (
        /^[^\s:]+\.[a-z0-9]{1,10}$/i.test(file) &&
        !DOC_FILE.test(file) &&
        !isIdeRuleSource(file) &&
        !isLinkedGuide(canonicalGuideCitation(file, guideFiles), guideFiles) &&
        astGrepRuleIdOf(finding) == null &&
        // The gate re-points a quote the instructions hold, but rejects one
        // too short to identify a rule before it looks there.
        !(
            teamInstructions?.trim() &&
            normalizeQuoteText(quote).length >= MIN_QUOTE_LENGTH &&
            findQuoteSection(teamInstructions, quote) != null
        )
    );
}

/**
 * The code-file citations (`isCodeFileSource`) whose quoted code is in the
 * cited file on the target branch, read with the reader the quote gate uses
 * for guides. The verifier compares the finding with that pattern; a quote
 * the file does not hold (a made-up line, a wrong file) is dropped.
 */
export async function checkCodeFileQuotes(
    findings: readonly FinderSuggestion[],
    readGuide: GuideFileReader,
): Promise<{
    passed: FinderSuggestion[];
    rejected: ConventionCheckRejected[];
}> {
    const passed: FinderSuggestion[] = [];
    const rejected: ConventionCheckRejected[] = [];
    for (const finding of findings) {
        const file = stripLeading((finding.source?.file ?? '').trim());
        const quote = finding.source?.quote ?? '';
        // A quote of markdown marks alone normalizes to nothing: no pattern.
        const needle = normalizeQuoteText(quote);
        const content = needle ? await readGuide(file).catch(() => null) : null;
        // Code holds "..." (spread, rest), so the whole quote is looked up
        // first; a quote the model shortened with "..." still matches by parts.
        const holds =
            content != null &&
            (normalizeQuoteText(content).includes(needle) ||
                findQuoteSection(content, quote) != null);
        if (holds) {
            passed.push(finding);
        } else {
            rejected.push({
                finding,
                reason: QUOTE_NOT_FOUND,
                detail: `quoted code not found in ${file} on the target branch`,
            });
        }
    }
    return { passed, rejected };
}

/**
 * A finding resting on a record in one of the team's systems the agent can
 * read (`Tracker__get_issue` → "Tracker issue IRR-12"). The prompt tells the
 * agent to cite that record; it quotes no guide, so the quote gate would drop
 * it as "not a guide linked to this review" (#2384). It is checked as a bug
 * instead, by the verifier like any other finding. A path or a file name
 * stays a guide citation.
 */
export function isTeamSystemSource(
    finding: FinderSuggestion,
    teamSystemTools: readonly string[] = [],
): boolean {
    const file = (finding.source?.file ?? '').trim();
    if (!file || /[\/\\]/.test(file) || /\.[a-z0-9]{1,8}$/i.test(file)) {
        return false;
    }
    // Tool names carry the connection's name sanitized (`Planck_Tracker`,
    // custom-agent-mcp.tools.ts); the model cites it as it reads
    // ("Planck Tracker issue IRR-12"). Compared with every separator as a
    // space on both sides.
    const words = (value: string) =>
        value
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, ' ')
            .trim();
    const systems = new Set(
        teamSystemTools
            .map((tool) => words(tool.split('__')[0] ?? ''))
            .filter((system) => !!system),
    );
    const cited = words(file);
    return [...systems].some(
        (system) => cited === system || cited.startsWith(`${system} `),
    );
}

/** The model cites a rule written in the agent's instructions by the name the
 *  prompt gives them (`<TeamInstructions>`). */
export function isTeamInstructionsSource(file: string): boolean {
    // Models name it loosely ("Team instructions (Agent name)"); only that
    // display-name suffix is dropped, so a repository file such as
    // `TeamInstructions.md` or `team-instructions/rules.md` stays a file.
    const name = (file ?? '')
        .trim()
        .replace(/\s*\([^()]*\)\s*$/, '')
        .replace(/[^A-Za-z]/g, '')
        .toLowerCase();
    return name === 'teaminstructions' || name === 'instructions';
}

async function findInSkillFiles(
    cited: string,
    quote: string,
    read: (file: string) => Promise<string | null>,
    listGuideDir: GuideDirLister | undefined,
): Promise<{ file: string; sectionText: string } | null> {
    if (!listGuideDir || !/(^|\/)SKILL\.md$/i.test(cited)) return null;
    const dir = cited.replace(/\/?SKILL\.md$/i, '');
    if (!dir) return null;
    const files = await listGuideDir(dir);
    let reads = 0;
    for (const raw of files) {
        const file = stripLeading(raw);
        if (
            file === cited ||
            !file.startsWith(`${dir}/`) ||
            // The same scope the knowledge resolver serves: files inside the
            // skill folder, at any depth (reads are capped below).
            !SKILL_TEXT_FILE.test(file)
        ) {
            continue;
        }
        if (reads++ >= MAX_SKILL_FALLBACK_FILES) break;
        const content = await read(file);
        const sectionText = content && findQuoteSection(content, quote);
        if (sectionText) return { file, sectionText };
    }
    return null;
}

/**
 * Reads guides from the PR's target branch in the review sandbox:
 * `git show refs/remotes/origin/<base>:<file>` (where the sandbox fetches the
 * base branch). Never the PR head — a PR that adds or edits a
 * guide must not get to quote its own rule.
 */
export function makeTargetBranchGuideReader(
    remoteCommands: RemoteCommands | undefined,
    baseBranch: string | undefined,
): GuideFileReader | undefined {
    const exec = remoteCommands?.exec;
    if (!exec || !baseBranch) return undefined;
    return async (file: string) => {
        const path = stripLeading(file);
        if (!path || path.split('/').includes('..')) return null;
        // Fully qualified: a bare `origin/<base>` resolves a tag of that name
        // first, and a fetch auto-follows tags onto the PR head.
        const r = await exec(
            `git show ${shellQuote(`refs/remotes/origin/${baseBranch}:${path}`)}`,
        );
        return r.exitCode === 0 ? r.stdout : null;
    };
}

/**
 * Lists a directory as it is on the PR's target branch, from the same ref the
 * guide reader uses, so a file the PR adds to a skill is never quotable.
 */
export function makeTargetBranchGuideLister(
    remoteCommands: RemoteCommands | undefined,
    baseBranch: string | undefined,
): GuideDirLister | undefined {
    const exec = remoteCommands?.exec;
    if (!exec || !baseBranch) return undefined;
    return async (dir: string) => {
        const path = stripLeading(dir).replace(/\/+$/, '');
        if (!path || path.split('/').includes('..')) return [];
        const r = await exec(
            // -z: names come raw, NUL-separated; without it git quotes and
            // octal-escapes non-ASCII paths (core.quotePath).
            `git ls-tree -r --name-only -z ${shellQuote(`refs/remotes/origin/${baseBranch}`)} -- ${shellQuote(`${path}/`)}`,
        );
        // A path missing on the branch lists nothing and exits 0; anything
        // else is a failure, not an empty skill.
        if (r.exitCode !== 0) {
            throw new Error(`git ls-tree exited ${r.exitCode}`);
        }
        return r.stdout.split('\0').filter(Boolean);
    };
}

/**
 * Where the quote gate reads guides from. With no guide of another
 * repository this is exactly the target-branch reader of the sandbox (and
 * nothing without one: convention findings then take HV2, as before). When a
 * linked guide lives in another repository (`owner/repo:path`), its reads go
 * through the knowledge reader, which reads that repository at its
 * configured ref or default branch; the reviewed repository's guides keep
 * the sandbox reader, or the knowledge reader when there is no sandbox.
 * A sandbox whose command channel cannot read the target branch (the local
 * sandbox refuses git) falls back to the knowledge reader, which reads the
 * same target branch the guides were loaded from.
 */
export function guideSourcesFor(
    guideFiles: readonly string[],
    knowledgeReader:
        Pick<BaseBranchReader, 'readFile' | 'listFiles'> | undefined,
    targetBranchReader: GuideFileReader | undefined,
    targetBranchLister: GuideDirLister | undefined,
): { readGuide: GuideFileReader; listGuideDir?: GuideDirLister } | undefined {
    const isOther = (path: string) =>
        parseKnowledgeSourcePath(stripLeading(path)) != null;
    const hasOtherRepository = guideFiles.some(isOther);
    if (!knowledgeReader) {
        if (!targetBranchReader) return undefined;
        // Nothing can read another repository here: its guides read as
        // unreadable (their quotes are rejected), never through the target
        // branch, which would look `owner/repo:path` up in this repository.
        return {
            readGuide: hasOtherRepository
                ? (file) =>
                      isOther(file)
                          ? Promise.resolve(null)
                          : targetBranchReader(file)
                : targetBranchReader,
            listGuideDir: targetBranchLister,
        };
    }
    if (!hasOtherRepository && !targetBranchReader) return undefined;
    const fromKnowledge: GuideFileReader = async (file) => {
        const read = await knowledgeReader.readFile(stripLeading(file));
        return read.status === 'ok' ? read.content : null;
    };
    const listFromKnowledge: GuideDirLister = (dir) =>
        knowledgeReader.listFiles(stripLeading(dir).replace(/\/+$/, ''));
    // The reviewed repository's guides: the sandbox's target-branch reads,
    // and the knowledge reader when those come back empty or fail.
    const readLocal: GuideFileReader = async (file) => {
        try {
            const read = await targetBranchReader?.(file);
            if (read != null) return read;
        } catch {
            // A timed-out command or a dead sandbox: same target branch below.
        }
        return fromKnowledge(file);
    };
    const listLocal: GuideDirLister = targetBranchLister
        ? async (dir) => {
              try {
                  return await targetBranchLister(dir);
              } catch {
                  return listFromKnowledge(dir);
              }
          }
        : listFromKnowledge;
    if (!hasOtherRepository) {
        return { readGuide: readLocal, listGuideDir: listLocal };
    }
    return {
        readGuide: (file) =>
            isOther(file) ? fromKnowledge(file) : readLocal(file),
        listGuideDir: (dir) =>
            isOther(dir) ? listFromKnowledge(dir) : listLocal(dir),
    };
}

function stripLeading(p: string): string {
    return (p ?? '')
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\.?\/+/, '');
}

function shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}
