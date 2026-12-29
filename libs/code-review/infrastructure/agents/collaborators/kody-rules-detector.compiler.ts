/**
 * T0 detector compiler + gate for kody-rules (issue #1449).
 *
 * A mechanical rule (no-console, no-debugger, deep-relative-import, …) does not
 * need an LLM at review time: it's a pattern over added lines. This compiles
 * such a rule ONCE (at authoring) into a deterministic detector, so review-time
 * runs pure code — the biggest cost lever, and the one part that stays free
 * regardless of the customer's BYOK model.
 *
 * SAFETY — the gate. An LLM writes the regex, but it never ships unchecked:
 *   1. it must reproduce the rule's own `incorrect` examples (recall), and
 *   2. it must NOT flag the rule's `correct` examples (precision), and
 *   3. (optional) it must not over-match a corpus of real code (false-positive
 *      rate below a threshold).
 * If any check fails, the rule is DECLINED → it falls back to the semantic
 * judge (T1). A weak/unknown BYOK model can therefore only reduce how many
 * rules get the free T0 treatment — never produce a wrong detector. Validated
 * on evals/kody-rules/detector-compiler-eval.js (98% behavioral recall, 6/6
 * semantic refusals on a capable model; a small model degrades to fewer-but-
 * still-safe T0 rules once the gate runs).
 *
 * The LLM call is injected (`runCompiler`) so this is unit-testable without a
 * live model. Detector representation starts as a single regex; the multi-clause
 * DSL (any/all/unless/ast) is a later extension of `DetectorPlan`.
 */
import { z } from 'zod';
import {
    IKodyRule,
    IKodyRuleCompileAttempt,
    IKodyRuleDetector,
    KodyRuleContextNeed,
} from '@libs/kodyRules/domain/interfaces/kodyRules.interface';
import { FileChange } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { ruleAppliesToFile } from '@libs/code-review/infrastructure/agents/collaborators/kody-rules-sharded.judge';
import { extensionScopeAppliesToFile } from '@libs/common/utils/kody-rules/file-patterns';
import {
    isCosmeticRule,
    mentionsFormatting,
} from '@libs/common/utils/kody-rules/is-cosmetic-rule';
import { wasDeclinedByLegacyCosmeticGate } from '@libs/common/utils/kody-rules/compile-hash';
import { reviewUnitKey } from '@libs/common/utils/kody-rules/review-unit';
import { createLogger } from '@libs/core/log/logger';
export { DETECTOR_COMPILER_VERSION } from './kody-rules-detector.compiler-version';

export { isCosmeticRule };

const detectorLogger = createLogger('KodyRulesDetector');

// ── the LLM side of the compiler (runs once at authoring) ────────────────────

/**
 * System prompt for the compile call. The INPUT-CONTRACT block is load-bearing:
 * without it, models anchor the regex to diff markers ('+', line numbers) and
 * the detector matches nothing (measured — gpt-5.4-mini went 29%→100% recall
 * once the contract was made explicit). Making it explicit removes the
 * model-dependence, which matters because on self-hosted the compiler runs on
 * the customer's BYOK model.
 *
 * Changing what this prompt or the output schema produces? Bump
 * DETECTOR_COMPILER_VERSION (./kody-rules-detector.compiler-version.ts), or
 * rules already attempted never see the change.
 */
export const COMPILER_SYSTEM_PROMPT = `You compile a team code-review rule into a deterministic detector, or decline.

A rule is MECHANICAL only if a single-line regular expression over the ADDED lines of a diff can detect every violation with high precision — no surrounding context, no cross-line or cross-file reasoning, no judgment about intent, naming quality, or whether something "should" exist elsewhere.

INPUT CONTRACT (critical): your regex is applied by the engine to the raw CONTENT of ONE added line of source code — the code text ONLY. Every diff marker is already stripped: there is NO leading '+', NO line number, NO '@@' header. So:
- Match the code itself (e.g. \`console\\.(log|warn|error)\\s*\\(\`).
- NEVER anchor to a '+' or a line-number prefix (do NOT write \`^\\+\` or \`^\\s*\\d+\`). Those never match.
- Assume single-line matching; you cannot see other lines.

If mechanical, emit a JavaScript-compatible regex (source only, no slashes) that matches a violating line of code CONTENT.
If not mechanical, decline — a wrong regex silently hides violations, which is worse than routing the rule to the LLM reviewer. When unsure, decline.

LANGUAGE SCOPE (answer this every time, mechanical or not). If the rule's text is specific to a language, an ecosystem, or a file kind — "Ruby does not require semicolons", "in React components", "in our migrations", "our Terraform modules" — list the file extensions it applies to in "extensions", lowercase and dot-prefixed, e.g. [".rb", ".rake", ".erb"]. Two things this list must get right: include EVERY extension that ecosystem really uses, templates and config included, because a missing one means real violations go unchecked; and write compound suffixes whole when the rule is about that file kind specifically (".blade.php", ".spec.ts", ".module.css", ".tf.json"). Omit "extensions" ONLY when the rule is genuinely language-agnostic (e.g. "no TODO comments", "no hardcoded credentials") — an unscoped rule is checked everywhere, which is the safe direction.

DECLINE COSMETIC RULES. Formatting and style that a linter or formatter owns — semicolons, quote style, blank lines, trailing whitespace, indentation, line length, brace placement, statements per line — must be declined even when a regex could match them perfectly. They are mechanically detectable and still not worth a review comment: the reviewer's linter already enforces them, so a hit is at best noise and at worst wrong. Set {"mechanical": false, "cosmetic": true}.

CONTEXT NEED (answer this every time, mechanical or not). The reviewer sees ONLY the changed lines — a few lines of context around each hunk, nothing else. Say in "contextNeed" what this rule must ALSO see to be judged at all:
THE TEST, applied before anything else: can you point at ONE changed line and say "this line breaks the rule"? If yes, the answer is "diff-only", whatever the rule is about. Only when the verdict depends on something the line cannot carry — a count, a comparison with another part of the file, the ABSENCE of something — does it need more.
- "diff-only" — one line carries the verdict. This is the answer for the great majority of rules: a forbidden API or import, a required argument or option, a wrong call, a naming convention, a magic number, a missing await, a secret in the wrong place, "use X instead of Y". Seeing more of the file would not change the answer, so asking for it buys nothing and costs the whole file on every shard.
- "full-file" — the verdict needs the rest of THIS file because it is a COUNT, a COMPARISON or an ABSENCE. Count: "a function must not exceed N lines", "no more than N parameters". Comparison: "do not repeat a block inside a file". Absence: "no unused imports" (the symbol appears nowhere else), "every exported class has a docstring" (the line above is missing). If you cannot name which of those three it is, it is not "full-file".
  NOT full-file, however file-ish it sounds: "use next/image instead of <img>", "never expose secrets to the client", "validate input with zod", "prefer Server Components". Each is decided by looking at the offending line. A rule naming a framework, a directory or a file kind is still diff-only — that tells you WHERE it applies, not what you must see to judge it.
- "symbol-references" — you must see where the changed symbols are used ELSEWHERE in the repository (e.g. "do not duplicate an existing helper", "an exported symbol nobody imports").
- "sibling-file" — you must know whether a related file exists (e.g. "every new endpoint has a test").
- "cited-file" — the rule points at another file whose content IS the convention.
A PR-SCOPE rule (one judged against the pull request as a whole, not a file) is always "diff-only": the whole-PR pass is not served by per-file retrieval, so any other answer silently buys it nothing.
Answer "diff-only" unless the rule plainly cannot be judged without more. Over-declaring is the expensive mistake, twice over: a rule asking for context the reviewer cannot fetch is not judged at all, and "full-file" makes every shard carrying that rule haul the whole file — which measurably costs recall as well as tokens. When unsure, answer "diff-only".

Return ONLY JSON: {"mechanical": true, "pattern": "<regex source>", "flags": "<optional>", "extensions": ["<.ext>", …], "contextNeed": "<diff-only|full-file|symbol-references|sibling-file|cited-file>", "reason": "<one sentence>"} or {"mechanical": false, "cosmetic": <true|false>, "extensions": ["<.ext>", …], "contextNeed": "<diff-only|full-file|symbol-references|sibling-file|cited-file>", "reason": "<one sentence>"}`;

export const compilerOutputSchema = z.object({
    mechanical: z.boolean(),
    pattern: z.string().optional(),
    flags: z.string().optional(),
    /** file extensions the rule's text scopes it to (issue #1831). */
    extensions: z.array(z.string()).optional(),
    /** the rule is linter-owned formatting; decline it (issue #1831). */
    cosmetic: z.boolean().optional(),
    /**
     * What the rule must see beyond the diff (issue #1826). Kept a loose
     * string, NOT an enum: an off-vocabulary answer must degrade to
     * `diff-only` via normalizeContextNeed, never fail the parse and take the
     * detector decision down with it.
     */
    contextNeed: z.string().optional(),
    reason: z.string().optional(),
});

/**
 * The compiler's context-need answer, normalized (issue #1826). Anything the
 * model invented, omitted, or mangled becomes `diff-only` — today's behavior,
 * and the safe direction: an over-declared need means the customer's rule
 * stops being judged whenever the retrieval cannot be satisfied.
 */
export function normalizeContextNeed(raw: unknown): KodyRuleContextNeed {
    if (typeof raw !== 'string') return 'diff-only';
    const need = raw.trim().toLowerCase();
    return (CONTEXT_NEEDS as readonly string[]).includes(need)
        ? (need as KodyRuleContextNeed)
        : 'diff-only';
}

/**
 * Exported so a spec can assert the classifier PROMPT offers every need the
 * domain accepts. A value added here and forgotten in the prompt can never be
 * produced: the feature would be unreachable and every rule would quietly fall
 * back to diff-only.
 */
export const CONTEXT_NEEDS: readonly KodyRuleContextNeed[] = [
    'diff-only',
    'full-file',
    'symbol-references',
    'sibling-file',
    'cited-file',
];

export function buildCompilerUserPrompt(rule: Partial<IKodyRule>): string {
    const parts = [
        `<Rule>`,
        `Title: ${rule.title}`,
        `Description: ${rule.rule}`,
    ];
    if (rule.examples?.length) {
        parts.push(`Examples:`);
        for (const ex of rule.examples) {
            parts.push(
                `- ${ex.isCorrect ? 'correct' : 'incorrect'}: ${JSON.stringify(ex.snippet)}`,
            );
        }
    }
    parts.push(
        `</Rule>`,
        ``,
        `Compile this rule or decline. Return ONLY the JSON.`,
    );
    if (wasDeclinedByLegacyCosmeticGate(rule)) {
        parts.push(
            'This rule was previously declined as formatting. Include "cosmetic": true for formatting or "cosmetic": false for a substantive rule.',
        );
    } else if (mentionsFormatting(rule)) {
        parts.push(
            'This rule mentions formatting. Include "cosmetic": true for formatting or "cosmetic": false for a substantive rule.',
        );
    }
    return parts.join('\n');
}

/**
 * The system prompt's mechanical template has no `cosmetic` key, so an
 * omitted verdict cannot clear a rule the local gate only half recognizes.
 */
export function needsExplicitCosmeticVerdict(
    rule: Partial<IKodyRule>,
): boolean {
    return wasDeclinedByLegacyCosmeticGate(rule) || mentionsFormatting(rule);
}

/**
 * Adapt a raw LLM call (returning the compiler JSON) into the `RunCompiler`
 * the gate consumes. The engine passes a closure backed by
 * `runStructuredReviewCall` (the AI SDK path, schema-validated against
 * compilerOutputSchema); tests pass a stub.
 */
export function makeLLMRunCompiler(
    call: (args: {
        system: string;
        user: string;
    }) => Promise<CompilerOutput | null>,
): RunCompiler {
    return (rule) =>
        call({
            system: COMPILER_SYSTEM_PROMPT,
            user: buildCompilerUserPrompt(rule),
        });
}

/** The compiled detector stored on the rule (single source of truth: domain). */
export type DetectorPlan = IKodyRuleDetector;

/** Raw compiler output from the LLM (before the gate). */
export interface CompilerOutput {
    mechanical: boolean;
    pattern?: string;
    flags?: string;
    extensions?: string[];
    cosmetic?: boolean;
    /** raw, un-normalized context need — run it through normalizeContextNeed. */
    contextNeed?: string;
    reason?: string;
}

/**
 * The injected single-shot LLM call: given a rule, decide mechanical-vs-semantic
 * and (if mechanical) emit a regex. Tests inject a stub. The engine wires it to
 * the customer's / Kodus's model.
 */
export type RunCompiler = (
    rule: Partial<IKodyRule>,
) => Promise<CompilerOutput | null>;

export interface CompileOptions {
    /** unlabeled real-code lines to stress-test false-positive rate. */
    corpus?: string[];
    /** reject a detector matching more than this fraction of the corpus. */
    maxCorpusMatchRate?: number;
    /** label for `compiledBy`. */
    modelName?: string;
}

export interface CompileResult {
    /** the safe-to-ship detector, or null when the rule stays semantic. */
    detector: DetectorPlan | null;
    cosmeticSource?: IKodyRuleCompileAttempt['cosmeticSource'];
    /** why it was declined/downgraded (for observability). */
    declineReason?:
        | 'not-mechanical'
        | 'invalid-regex'
        | 'unsafe-regex'
        | 'missed-incorrect-example'
        | 'flagged-correct-example'
        | 'over-matches-corpus'
        | 'no-usable-examples'
        | 'cosmetic';
}

/**
 * Normalize the compiler's `extensions` into lowercase dot-prefixed entries,
 * dropping anything that isn't a plausible extension. Returns undefined for an
 * empty/absent list so "no scope" stays distinguishable from "scoped to
 * nothing" — the latter would silently disable the rule.
 */
export function normalizeDetectorExtensions(
    extensions?: string[],
): string[] | undefined {
    if (!Array.isArray(extensions)) return undefined;
    const out = new Set<string>();
    for (const raw of extensions) {
        if (typeof raw !== 'string') continue;
        // The prompt's own JSON template writes the placeholder as `<.ext>`,
        // and models copy the angle brackets into the answer. Measured on real
        // rules: "Avoid N+1 SQL Queries Inside Loops" came back as
        // ["<.sql>","<.rb>",…] — the languages were right and every entry was
        // then rejected, shipping the rule unscoped. The brackets are the
        // template's punctuation and can never be part of an extension, so
        // stripping them recovers a correct answer without loosening what
        // counts as one: the pattern below still rejects globs and paths.
        const e = raw
            .trim()
            .toLowerCase()
            .replace(/^<+|>+$/g, '')
            .trim();
        if (!e) continue;
        const dotted = e.startsWith('.') ? e : `.${e}`;
        // A real extension: one or more dot-prefixed alphanumeric segments.
        // Compound suffixes are first-class because whole ecosystems name files
        // that way — `.blade.php`, `.spec.ts`, `.d.ts`, `.module.css`,
        // `.stories.tsx`, `.tar.gz` — and a single-segment pattern threw the
        // second half away. Measured on real rules: one answered
        // [".php", ".blade.php"] and lost the compound half.
        //
        // NOTHING here names a language. The shape is the only thing checked,
        // so an ecosystem nobody thought of works the day a rule mentions it —
        // which is the requirement, since a customer's rules can target any
        // technology. Globs ("*.rb"), paths ("app/models/") and prose still
        // fail, because `*` and `/` are outside the segment alphabet.
        if (!/^(?:\.[a-z0-9_+-]{1,12}){1,3}$/.test(dotted)) continue;
        out.add(dotted);
    }
    return out.size ? [...out] : undefined;
}

/** Longest detector pattern we persist. A compiled rule is a simple line
 *  matcher; anything longer is more likely an unbounded/backtracking construct
 *  than a legitimate detector. */
const MAX_PATTERN_LEN = 200;

/**
 * Reject regex shapes prone to catastrophic backtracking (ReDoS). An LLM (or a
 * malicious rule author) can pass the example/corpus gate with a pattern like
 * `(a+)+$` that still hangs on a long adversarial line at review time. This is
 * a conservative heuristic — a quantifier applied to a group/class that itself
 * contains a quantifier — plus a length cap. Rejected patterns fall back to the
 * semantic judge; combined with the per-line length cap in runDetector, a
 * shipped detector can't blow up review time.
 */
export function isDetectorRegexSafe(pattern: string): boolean {
    if (!pattern || pattern.length > MAX_PATTERN_LEN) return false;
    // Nested quantifier: a group or char-class that itself contains a
    // quantifier-ish char (+/*/}), followed by an outer quantifier —
    // the classic ReDoS shape. The outer quantifier must be matched in
    // full (*, +, {n,}, {n,m}) — an earlier version only matched a bare
    // `*`/`+` right after the group, so bounded forms like `(a+){3,}` or
    // `(a*){5}` (both valid, both still catastrophic) slipped through.
    // The char-class branch requires the SAME inner-quantifier-char
    // check as the group branch — without it, this flagged every
    // ordinary `[a-z]+`-shaped detector as unsafe, which would have
    // declined nearly every char-class-based pattern.
    const NESTED_QUANTIFIER =
        /(\([^()]*[+*}][^()]*\)|\[[^\]]*[+*}][^\]]*\])\s*([*+]|\{\d+,?\d*\})/;
    return !NESTED_QUANTIFIER.test(pattern);
}

/** Extract the content of one added diff line from a `NN +code` shard line. */
function addedLineContent(line: string): string | null {
    const m = line.match(/^\s*\d+\s*\+(.*)$/);
    return m ? m[1] : null;
}

/**
 * The COMPILE-TIME gate: compile the rule and only promote to T0 if the emitted
 * regex reproduces the rule's own examples (and, if provided, doesn't over-match
 * a code corpus). Otherwise decline → the rule stays on the semantic judge.
 */
export async function compileRuleDetector(
    rule: Partial<IKodyRule>,
    runCompiler: RunCompiler,
    opts: CompileOptions = {},
): Promise<CompileResult> {
    // NOTE (#1786): deliberately NOT normalized. Unlike the finder/rules/verdict
    // boundaries, this compiler ships a REGEX detector — recovering an off-schema
    // model output and promoting a wrong regex would SILENTLY HIDE violations,
    // which is worse than declining (see the prompt: "when unsure, decline"). So
    // any off-schema shape correctly falls through to decline → semantic judge.
    // Cosmetic rules never get a detector (issue #1831) — checked BEFORE the
    // LLM call so a linter-owned rule costs nothing to reject, and independently
    // of whether the model remembered to set `cosmetic`.
    if (isCosmeticRule(rule)) {
        return {
            detector: null,
            declineReason: 'cosmetic',
            cosmeticSource: 'gate',
        };
    }

    const out = await runCompiler(rule);
    // A model can omit cosmetic on mechanical answers. A legacy decline or a
    // rule mentioning formatting needs an explicit non-cosmetic verdict.
    if (
        out?.cosmetic === true ||
        (out?.cosmetic !== false && needsExplicitCosmeticVerdict(rule))
    ) {
        return {
            detector: null,
            declineReason: 'cosmetic',
            ...(out && { cosmeticSource: 'model' as const }),
        };
    }
    if (!out || out.mechanical !== true || !out.pattern) {
        return { detector: null, declineReason: 'not-mechanical' };
    }

    let rx: RegExp;
    try {
        rx = new RegExp(out.pattern, out.flags || '');
    } catch {
        return { detector: null, declineReason: 'invalid-regex' };
    }

    // ReDoS guard: never persist a backtracking-prone pattern (it would run on
    // every added line at review time). Decline → semantic judge.
    if (!isDetectorRegexSafe(out.pattern)) {
        return { detector: null, declineReason: 'unsafe-regex' };
    }

    // Gate 1+2: the rule's own labeled examples. Examples may be full snippets
    // (multi-line) or single lines — test each line of a snippet.
    const examples = rule.examples ?? [];
    const bad = examples.filter((e) => e && e.isCorrect === false && e.snippet);
    const good = examples.filter((e) => e && e.isCorrect === true && e.snippet);
    const anyLineMatches = (snippet: string) =>
        snippet.split('\n').some((ln) => {
            rx.lastIndex = 0;
            return rx.test(ln);
        });

    if (bad.length === 0 && good.length === 0) {
        // No labeled signal: we cannot safely promote a loose regex. Default to
        // semantic unless a corpus is provided (precision-only) — conservative.
        if (!opts.corpus?.length) {
            return { detector: null, declineReason: 'no-usable-examples' };
        }
    }
    // recall: every incorrect example must be flagged.
    for (const e of bad) {
        if (!anyLineMatches(e.snippet)) {
            return {
                detector: null,
                declineReason: 'missed-incorrect-example',
            };
        }
    }
    // precision: no correct example may be flagged.
    for (const e of good) {
        if (anyLineMatches(e.snippet)) {
            return { detector: null, declineReason: 'flagged-correct-example' };
        }
    }

    // Gate 3 (optional): corpus false-positive rate. Real violations are rare in
    // ordinary code, so a detector lighting up a large share of the corpus is
    // too loose (e.g. `\bany\b` matching the word "any" everywhere).
    if (opts.corpus?.length) {
        const threshold = opts.maxCorpusMatchRate ?? 0.02; // 2%
        let hits = 0;
        for (const ln of opts.corpus) {
            rx.lastIndex = 0;
            if (rx.test(ln)) hits++;
        }
        if (hits / opts.corpus.length > threshold) {
            return { detector: null, declineReason: 'over-matches-corpus' };
        }
    }

    return {
        detector: {
            type: 'regex',
            pattern: out.pattern,
            flags: out.flags,
            compiledBy: opts.modelName,
            reason: out.reason,
            extensions: normalizeDetectorExtensions(out.extensions),
        },
        // Reaching here past the verdict check means the model said false.
        ...(needsExplicitCosmeticVerdict(rule) && {
            cosmeticSource: 'model' as const,
        }),
    };
}

/** Skip absurdly long added lines when running detectors — a ReDoS input
 *  bound (real source lines are short; minified blobs aren't rule targets). */
const MAX_MATCH_LINE_LEN = 2000;

/** One detector match at review time. */
export interface DetectorHit {
    filename: string;
    line: number;
    code: string;
}

/**
 * CPU a single detector may spend on one review. A compiled detector is an
 * LLM-written regex that runs synchronously on the worker's event loop, on
 * every added line; the compile-time guard only rejects nested quantifiers, so
 * a polynomial shape (`.*X[^/]*Y`, unanchored) still ships and costs ~1s per
 * 2000-char line (MAX_MATCH_LINE_LEN bounds one line, not their number).
 *
 * Past this budget the detector stops for the review and the lines it did not
 * reach are NOT checked: a mechanical rule reaches the judge only for files
 * where its detector fired, so in this review the rule stays silent on them.
 * The warning names the pattern so the rule can be recompiled.
 */
export const DETECTOR_REVIEW_BUDGET_MS = 250;

export interface RunDetectorOptions {
    budgetMs?: number;
    /** Clock, injectable in tests. */
    now?: () => number;
    /** Called once when the budget runs out (which lines were left out). */
    onBudgetExceeded?: (info: {
        elapsedMs: number;
        linesChecked: number;
        filesLeft: number;
    }) => void;
}

/**
 * REVIEW-TIME execution: run a compiled detector over the ADDED lines of the
 * changed files. Pure code, no LLM. The hits are candidates — a cheap
 * confirm-on-hits LLM pass filters false positives and writes the comment.
 */
export function runDetector(
    plan: DetectorPlan,
    changedFiles: Array<{
        filename: string;
        patchWithLinesStr?: string;
        patch?: string;
    }>,
    opts: RunDetectorOptions = {},
): DetectorHit[] {
    let rx: RegExp;
    try {
        rx = new RegExp(plan.pattern, plan.flags || '');
    } catch {
        return [];
    }
    const budgetMs = opts.budgetMs ?? DETECTOR_REVIEW_BUDGET_MS;
    const now = opts.now ?? Date.now;
    const started = now();
    let linesChecked = 0;
    const hits: DetectorHit[] = [];
    for (let fi = 0; fi < changedFiles.length; fi++) {
        const f = changedFiles[fi];
        const diff = f.patchWithLinesStr ?? f.patch ?? '';
        for (const raw of diff.split('\n')) {
            const m = raw.match(/^\s*(\d+)\s*\+(.*)$/);
            if (!m) continue;
            const line = Number(m[1]);
            const code = m[2];
            // Belt-and-suspenders ReDoS bound: a pathological line can't feed
            // a huge input to the matcher even if a bad pattern slipped the
            // compile-time guard. Real code lines are short; skip absurd ones.
            if (code.length > MAX_MATCH_LINE_LEN) continue;
            rx.lastIndex = 0;
            if (Number.isFinite(line) && rx.test(code)) {
                hits.push({ filename: f.filename, line, code });
            }
            linesChecked++;
            const elapsedMs = now() - started;
            if (elapsedMs > budgetMs) {
                opts.onBudgetExceeded?.({
                    elapsedMs,
                    linesChecked,
                    filesLeft: changedFiles.length - fi - 1,
                });
                return hits;
            }
        }
    }
    return hits;
}

/**
 * Where a compiled detector fired: review unit key → filename → ascending line
 * numbers. This is the whole T0 review-time output now (issue #1831). It answers
 * both questions the judge needs: which files a mechanical rule must be judged
 * on (only the ones its regex fired in — everything else stays free), and which
 * lines to put in front of the model as candidates.
 *
 * Keyed by `reviewUnitKey`, not by `uuid`: a long rule reaches review as one
 * unit per atom, all carrying the parent's `uuid` (#2509).
 */
export type DetectorHitIndex = Map<string, Map<string, number[]>>;

/**
 * Does this file fall inside the detector's compiled language scope?
 *
 * A detector with no `extensions` is unscoped and applies everywhere — the
 * pre-#1831 behavior, kept because a genuinely language-agnostic rule ("no
 * hardcoded credentials") must not be silently narrowed, and because the 424
 * detectors already in the fleet carry no scope until they are recompiled.
 * Their false positives are now caught by the judge instead.
 */
export function detectorAppliesToFile(
    filename: string,
    detector: DetectorPlan,
): boolean {
    // Suffix matching, extensionless files abstaining — see
    // `extensionScopeAppliesToFile`. The semantic judge narrows by the
    // rule-level `fileScope` through that same predicate, so a detector and a
    // semantic rule carrying the same extensions can never disagree about
    // which files they cover.
    return extensionScopeAppliesToFile(filename, detector.extensions);
}

/**
 * T0 REVIEW-TIME: run every compiled detector over the added lines of the
 * path-applicable, extension-applicable changed files and return WHERE each one
 * fired.
 *
 * This used to be `buildDetectorViolations`, and it published a PR comment per
 * hit with no LLM anywhere in the path. Issue #1831 measured what that costs:
 * one Ruby-scoped rule, run over 40 real polyglot PRs, published 614 comments —
 * 93.6% of them on files of another language entirely (.tsx, .scss, .jsx), and
 * of the remainder, the `.rb` hits were SQL inside heredocs and the `.erb` hits
 * were JavaScript embedded in a template. Not one true violation. In production
 * the same path rejected at 44.6% thumbs-down against 6.2% for the LLM judge.
 *
 * A regex cannot see the things that make those hits wrong — the file's
 * language, a heredoc, a comment, an embedded second language — so the regex no
 * longer gets to decide. It is now a ROUTER: cheap, deterministic, and its only
 * job is to say which (rule, file) pairs are worth an LLM's attention. The
 * judge that already handles semantic rules confirms or rejects each candidate
 * with the whole file diff in front of it.
 *
 * The cost argument survives: a file where nothing matched never reaches a
 * model, so a precise detector still costs ~nothing, and a noisy one costs in
 * proportion to its noise — which is the right incentive.
 */
export function buildDetectorCandidates(
    rules: Array<Partial<IKodyRule>>,
    changedFiles: FileChange[],
): DetectorHitIndex {
    const index: DetectorHitIndex = new Map();
    for (const rule of rules) {
        if (!rule.detector) continue;
        const key = reviewUnitKey(rule);
        if (!key) continue;
        const files = changedFiles.filter(
            (f) =>
                ruleAppliesToFile(f.filename, rule.path) &&
                detectorAppliesToFile(f.filename, rule.detector!),
        );
        const hits = runDetector(rule.detector, files, {
            onBudgetExceeded: (info) =>
                detectorLogger.warn({
                    message: `Kody rule detector ${key} exceeded its ${DETECTOR_REVIEW_BUDGET_MS}ms review budget; stopped early (the regex backtracks: recompile it)`,
                    context: 'KodyRulesDetector',
                    metadata: {
                        ruleUuid: rule.uuid,
                        reviewUnitKey: key,
                        pattern: rule.detector!.pattern,
                        flags: rule.detector!.flags,
                        ...info,
                    },
                }),
        });
        for (const h of hits) {
            let perFile = index.get(key);
            if (!perFile) index.set(key, (perFile = new Map()));
            const lines = perFile.get(h.filename);
            if (lines) lines.push(h.line);
            else perFile.set(h.filename, [h.line]);
        }
    }
    // Ascending, de-duplicated: the same line can match once per detector run
    // and the prompt should list each candidate once, in file order.
    for (const perFile of index.values()) {
        for (const [filename, lines] of perFile) {
            perFile.set(
                filename,
                [...new Set(lines)].sort((a, b) => a - b),
            );
        }
    }
    return index;
}
