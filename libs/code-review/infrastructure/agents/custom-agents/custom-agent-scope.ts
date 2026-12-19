import {
    isFileMatchingGlob,
    isFileMatchingGlobCaseInsensitive,
} from '@libs/common/utils/glob-utils';
import {
    customAgentSlug,
    type CustomAgentConfig,
    type CustomAgentPrCondition,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { SECRET_FILE_GLOBS } from '@libs/code-review/infrastructure/agents/engine/secret-files';
import {
    hasConfirmedRisk,
    type RiskAssessmentResult,
} from '@libs/code-review/domain/risk/risk-assessment';
import { withoutKodySummary } from '@libs/common/utils/codeManagement/kody-pr-summary';

export { customAgentSlug };

/**
 * Custom review agents (#2172): which agents run on a review, and on which
 * of its files.
 */

/**
 * The changed files an agent reviews: those its `include` globs match (every
 * file when it lists none), minus those its `exclude` globs match.
 */
export function filesInAgentScope<T extends { filename: string }>(
    agent: Pick<CustomAgentConfig, 'scope'>,
    changedFiles: readonly T[],
): T[] {
    const { include, exclude } = agentGlobs(agent);
    const includeAll = withLiteralBrackets(include);
    const excludeAll = withLiteralBrackets(exclude);
    return changedFiles.filter(
        (file) =>
            (include.length === 0 ||
                isFileMatchingGlob(file.filename, includeAll)) &&
            !isFileMatchingGlob(file.filename, excludeAll),
    );
}

// The files the review's ignore paths set aside that an agent still reviews:
// those one of its include globs names explicitly (namesFilesExplicitly) and
// its excludes leave in, never a secret file (SECRET_FILE_GLOBS). A team that
// ignores `package.json`, or a default such as `**/prod/**`, still meant an
// agent written for `package.json` or `infra/**/*.tf` to read it; a broad
// glob such as `**/*.ts` or a folder such as `web/**` did not ask for the
// ignored files, so it does not get them. Callers pass only files that still
// exist: a deleted file is reviewed by no one.
export function ignoredFilesInAgentScope<T extends { filename: string }>(
    agent: Pick<CustomAgentConfig, 'scope'>,
    ignoredFiles: readonly T[],
): T[] {
    const explicit = withLiteralBrackets(
        agentGlobs(agent).include.filter(namesFilesExplicitly),
    );
    if (!explicit.length) {
        return [];
    }
    return filesInAgentScope(agent, ignoredFiles).filter(
        (file) =>
            isFileMatchingGlob(file.filename, explicit) &&
            !isFileMatchingGlobCaseInsensitive(
                file.filename,
                SECRET_FILE_GLOBS,
            ),
    );
}

/**
 * The ignored files a review hands to its custom agents: those at least one
 * agent selectCustomAgents dispatches reviews by ignoredFilesInAgentScope,
 * deleted files left out. Every stage that weighs files beyond the reviewed
 * ones reads them here; empty without custom agents.
 */
export function ignoredFilesForCustomAgents<
    T extends { filename: string; status?: string },
>(
    review: {
        codeReviewConfig?: { customAgents?: CustomAgentConfig[] };
        onlyCustomAgent?: string;
        riskAssessment?: RiskAssessmentResult;
        pullRequest?: CustomAgentPullRequest;
    },
    ignoredFiles: readonly T[] | undefined,
): T[] {
    const agents = selectCustomAgents(
        review.codeReviewConfig?.customAgents,
        review.onlyCustomAgent,
        review.riskAssessment,
        review.pullRequest,
    );
    const existing = (ignoredFiles ?? []).filter(
        (file) => file?.filename && file.status !== 'removed',
    );
    if (!agents.length || !existing.length) {
        return [];
    }
    const named = new Set(
        agents.flatMap((agent) =>
            ignoredFilesInAgentScope(agent, existing).map(
                (file) => file.filename,
            ),
        ),
    );
    return existing.filter((file) => named.has(file.filename));
}

/**
 * Whether a review runs for its custom agents alone: every changed file is
 * ignored and an agent names some of them (ignoredFilesForCustomAgents). The
 * built-in reviewers and the rest of the review have no file to look at.
 */
export function reviewsOnlyIgnoredFiles(review: {
    codeReviewConfig?: { customAgents?: CustomAgentConfig[] };
    onlyCustomAgent?: string;
    riskAssessment?: RiskAssessmentResult;
    pullRequest?: CustomAgentPullRequest;
    changedFiles?: readonly unknown[];
    ignoredFileChanges?: ReadonlyArray<{ filename: string; status?: string }>;
}): boolean {
    return (
        !review.changedFiles?.length &&
        ignoredFilesForCustomAgents(review, review.ignoredFileChanges).length >
            0
    );
}

// Whether an include glob names its files rather than sweeping them up: it
// does when at least one of its path segments is literal, a directory or a
// file name with no glob syntax in it, and its last segment says more than
// `*` or `**`. `package.json`, `apps/web/package.json`, `**/Dockerfile` and
// `infra/**/*.tf` name files; a folder such as `src/**` or `apps/web/*` does
// not, nor do `**`, `**/*`, `**/*.ts` and `*.{ts,tsx}`, which have no literal
// segment, and neither does a segment that only starts literal
// (`Dockerfile.*`). `.` segments are not names.
export function namesFilesExplicitly(glob: string): boolean {
    const segments = glob
        .trim()
        .split('/')
        .filter((segment) => segment && segment !== '.');
    const last = segments[segments.length - 1];
    return (
        last !== undefined &&
        last !== '*' &&
        last !== '**' &&
        segments.some((segment) => !hasGlobSyntax(segment))
    );
}

// `(` and `[` also open a literal Next.js route folder, `(shop)` or `[id]`;
// read as glob syntax they can only make a segment non-literal, so such a
// folder never names files on its own.
const hasGlobSyntax = (segment: string) => /[*?[\]{}()]/.test(segment);

/** An agent's include and exclude globs, trimmed, with a `!glob` written
 *  among the includes moved to the excludes. */
function agentGlobs(agent: Pick<CustomAgentConfig, 'scope'>): {
    include: string[];
    exclude: string[];
} {
    const globs = (list?: string[]) =>
        (list ?? []).map((g) => (g ?? '').trim()).filter(Boolean);
    // A `!glob` written among the includes is an exclusion: matched as a
    // pattern of its own it matches every other file and widens the scope.
    // `!(…)` is a negative extglob, an include pattern of its own.
    const isNegation = (g: string) => g.startsWith('!') && !g.startsWith('!(');
    const includeGlobs = globs(agent.scope?.include);
    return {
        include: includeGlobs.filter((g) => !isNegation(g)),
        exclude: [
            ...globs(agent.scope?.exclude),
            ...includeGlobs
                .filter(isNegation)
                .map((g) => g.slice(1))
                .filter(Boolean),
        ],
    };
}

/**
 * Each glob, plus its copy with `(`, `)`, `[` and `]` escaped. Those are glob
 * syntax, so a Next.js route folder written as is, `src/app/(shop)/[id]/**`,
 * matched no file; the escaped copy matches the path literally while the
 * original keeps its meaning as a glob. A backslash, the escape character
 * itself, is escaped in the copy too.
 */
function withLiteralBrackets(patterns: string[]): string[] {
    return patterns.flatMap((p) => {
        const literal = p.replace(/[()[\]\\]/g, '\\$&');
        // A literal copy of a leading `!(…)` would read as a negation and
        // match nearly every file.
        return literal === p || p.startsWith('!') ? [p] : [p, literal];
    });
}

/**
 * The PR's call graph cut down to an agent's files: the changed functions and
 * imports of other files are removed, so a scoped agent is not pointed at code
 * outside its scope. The PR-wide summary goes with them, its counts no longer
 * holding. Empty when none of the agent's files is in the graph.
 */
export function scopeCallGraph(
    callGraph: string | undefined,
    paths: readonly string[],
): string | undefined {
    if (!callGraph) {
        return callGraph;
    }
    const inScope = new Set(paths);
    const fileOf = (tag: string, attr: string) =>
        tag.match(new RegExp(`\\b${attr}="([^"]*)"`))?.[1];
    let kept = 0;
    const scoped = callGraph
        .replace(
            /[ \t]*<ChangedFunction\b[^>]*>[\s\S]*?<\/ChangedFunction>[ \t]*\n?/g,
            (block) => {
                if (inScope.has(fileOf(block, 'file') ?? '')) {
                    kept++;
                    return block;
                }
                return '';
            },
        )
        .replace(/[ \t]*<Import\b[^>]*\/>[ \t]*\n?/g, (tag) =>
            inScope.has(fileOf(tag, 'source') ?? '') ||
            inScope.has(fileOf(tag, 'target') ?? '')
                ? tag
                : '',
        )
        .replace(/[ \t]*<Imports>\s*<\/Imports>[ \t]*\n?/g, '')
        .replace(/[ \t]*<Summary\b[^>]*\/>[ \t]*\n?/g, '')
        .replace(/\n{3,}/g, '\n\n');
    return kept > 0 ? scoped : '';
}

/**
 * The agents a review dispatches. A normal review runs every enabled one
 * whose run conditions hold: `runWhen` and `prConditions`. `@kody -v <slug>`
 * asks for one agent by its slug; it runs even while disabled and whatever
 * its conditions, so a team can try an agent before turning it on.
 */
export function selectCustomAgents(
    agents: readonly CustomAgentConfig[] | undefined,
    onlySlug?: string,
    risk?: RiskAssessmentResult,
    pullRequest?: CustomAgentPullRequest,
): CustomAgentConfig[] {
    return customAgentCandidates(agents, onlySlug).filter(
        (agent) => !customAgentSkipReason(agent, risk, pullRequest, onlySlug),
    );
}

/**
 * Why a candidate agent does not start on this review: its risk condition,
 * then its pull-request conditions. Undefined when it runs.
 */
export function customAgentSkipReason(
    agent: Pick<CustomAgentConfig, 'runWhen' | 'prConditions'>,
    risk: RiskAssessmentResult | undefined,
    pullRequest: CustomAgentPullRequest | undefined,
    onlySlug?: string,
):
    | {
          status: 'risk-condition-not-met';
          reason: NonNullable<ReturnType<typeof customAgentRiskSkipReason>>;
      }
    | { status: 'pr-condition-not-met'; reason: string }
    | undefined {
    const risky = customAgentRiskSkipReason(agent, risk, onlySlug);
    if (risky) {
        return { status: 'risk-condition-not-met', reason: risky };
    }
    const unmet = customAgentPrConditionSkipReason(
        agent,
        pullRequest,
        onlySlug,
    );
    return unmet
        ? { status: 'pr-condition-not-met', reason: unmet }
        : undefined;
}

/** Candidates before the run conditions, retained for explicit skip reporting. */
export function customAgentCandidates(
    agents: readonly CustomAgentConfig[] | undefined,
    onlySlug?: string,
): CustomAgentConfig[] {
    if (!agents?.length) {
        return [];
    }
    if (onlySlug) {
        const wanted = customAgentSlug(onlySlug);
        const match = agents.find((a) => customAgentSlug(a.name) === wanted);
        return match ? [match] : [];
    }
    // A save refuses two agents sharing a slug; a config saved before that
    // check runs the first, since run names and usage are keyed by slug.
    const seen = new Set<string>();
    return agents.filter((a) => {
        if (!a.enabled) return false;
        const slug = customAgentSlug(a.name);
        if (seen.has(slug)) return false;
        seen.add(slug);
        return true;
    });
}

export function customAgentRiskSkipReason(
    agent: Pick<CustomAgentConfig, 'runWhen'>,
    risk: RiskAssessmentResult | undefined,
    onlySlug?: string,
): 'risk-not-found' | 'risk-disabled' | 'risk-unavailable' | undefined {
    if (onlySlug || agent.runWhen !== 'risk-found' || hasConfirmedRisk(risk))
        return undefined;
    if (risk?.status === 'assessed') return 'risk-not-found';
    return risk?.status === 'disabled' ? 'risk-disabled' : 'risk-unavailable';
}

/**
 * The pull request as the review pipeline holds it. Labels arrive as `tags`
 * from a webhook and as `labels` when the PR was fetched for a comment
 * command; both are read.
 */
export interface CustomAgentPullRequest {
    title?: string;
    body?: string;
    head?: { ref?: string };
    tags?: readonly string[];
    labelsUnavailable?: boolean;
    labels?: ReadonlyArray<string | { name?: string }>;
}

/**
 * The first pull-request condition (#2974) the PR does not meet, described
 * for the skip record (`condition 1: title-or-description contains`), or
 * undefined when every condition holds or the agent has none. The PR's own
 * text is never echoed. `@kody -v` bypasses the conditions.
 */
export function customAgentPrConditionSkipReason(
    agent: Pick<CustomAgentConfig, 'prConditions'>,
    pullRequest: CustomAgentPullRequest | undefined,
    onlySlug?: string,
): string | undefined {
    const conditions = agent.prConditions ?? [];
    if (onlySlug || !conditions.length) {
        return undefined;
    }
    const index = conditions.findIndex(
        (condition) => !prConditionHolds(condition, pullRequest),
    );
    if (index < 0) {
        return undefined;
    }
    const unmet = conditions[index];
    if (unmet.field === 'label' && pullRequest?.labelsUnavailable) {
        return `condition ${index + 1}: label lookup unavailable`;
    }
    return `condition ${index + 1}: ${unmet.field} ${unmet.operator}`;
}

/** Whether the PR meets one condition: one of its values matches. */
export function prConditionHolds(
    condition: CustomAgentPrCondition,
    pullRequest: CustomAgentPullRequest | undefined,
): boolean {
    const values = (condition.values ?? [])
        .map((value) => (typeof value === 'string' ? value.trim() : ''))
        .filter(Boolean)
        .map((value) => value.toLowerCase());
    // A condition with no usable value restricts to nothing it can check:
    // it is not met, so the agent stays off instead of running everywhere.
    if (!values.length) {
        return false;
    }
    if (condition.field === 'label') {
        if (pullRequest?.labelsUnavailable) return false;
        const labels = new Set(pullRequestLabels(pullRequest));
        return values.some((value) => labels.has(value));
    }
    const texts = prConditionTexts(condition.field, pullRequest);
    return texts.some((text) =>
        values.some((value) =>
            condition.operator === 'starts-with'
                ? text.trimStart().startsWith(value)
                : containsAtWordStart(text, value),
        ),
    );
}

/**
 * Whether `value` occurs in `text` where a word starts: `pf` matches
 * `pf-12`, `fix pf 12` and `(pf12)`, not `upfront`. A value that itself
 * starts with punctuation or a space matches anywhere.
 */
function containsAtWordStart(text: string, value: string): boolean {
    if (!isWordChar(value[0])) {
        return text.includes(value);
    }
    for (
        let at = text.indexOf(value);
        at >= 0;
        at = text.indexOf(value, at + 1)
    ) {
        if (at === 0 || !isWordChar(text[at - 1])) {
            return true;
        }
    }
    return false;
}

const isWordChar = (char: string | undefined) =>
    !!char && /[\p{L}\p{N}_]/u.test(char);

/**
 * The PR's texts a field names, lower-cased; a branch without `refs/heads/`.
 * The description is the author's: the summary Kody writes into it is
 * dropped, or a condition could be met by generated text and flip with each
 * review.
 */
function prConditionTexts(
    field: CustomAgentPrCondition['field'],
    pullRequest: CustomAgentPullRequest | undefined,
): string[] {
    const title = () => pullRequest?.title ?? '';
    const description = () => withoutKodySummary(pullRequest?.body ?? '');
    const branch = () =>
        (pullRequest?.head?.ref ?? '').replace(/^refs\/heads\//, '');
    const texts =
        field === 'title'
            ? [title()]
            : field === 'description'
              ? [description()]
              : field === 'title-or-description'
                ? [title(), description()]
                : field === 'branch'
                  ? [branch()]
                  : [];
    return texts.map((text) => text.toLowerCase());
}

/** The PR's labels, trimmed and lower-cased, from `tags` and `labels`. */
function pullRequestLabels(
    pullRequest: CustomAgentPullRequest | undefined,
): string[] {
    const raw = [
        ...(pullRequest?.tags ?? []),
        ...(pullRequest?.labels ?? []).map((label) =>
            typeof label === 'string' ? label : label?.name,
        ),
    ];
    return raw
        .filter((label): label is string => typeof label === 'string')
        .map((label) => label.trim().toLowerCase())
        .filter(Boolean);
}

/**
 * The reply to `@kody -v <slug>` when no configured agent answers to the
 * slug, listing the slugs that do; undefined when one does.
 */
export function unknownCustomAgentReply(
    agents: readonly Pick<CustomAgentConfig, 'name'>[] | undefined,
    onlySlug: string,
): string | undefined {
    const wanted = customAgentSlug(onlySlug);
    const slugs = [
        ...new Set((agents ?? []).map((a) => customAgentSlug(a.name))),
    ];
    if (slugs.includes(wanted)) {
        return undefined;
    }
    const known = slugs.length
        ? `Agents: ${slugs.map((slug) => `\`${slug}\``).join(', ')}.`
        : 'It has no custom agents.';
    return `No custom agent named \`${onlySlug}\` on this repository. ${known}`;
}

// The `@kody -v <slug>` parser lives with the other PR comment commands; the
// webhook handlers read it there.
export { parseCustomAgentCommand } from '@libs/common/utils/codeManagement/codeCommentMarkers';
