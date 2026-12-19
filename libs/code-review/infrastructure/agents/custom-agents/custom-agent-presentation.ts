import * as crypto from 'crypto';

import { LabelType } from '@libs/common/utils/codeManagement/labels';
import { SeverityLevel } from '@libs/common/utils/enums/severityLevel.enum';
import type {
    CodeSuggestion,
    CommentResult,
    CustomAgentConfig,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { DeliveryStatus } from '@libs/platformData/domain/pullRequests/enums/deliveryStatus.enum';
import { PriorityStatus } from '@libs/platformData/domain/pullRequests/enums/priorityStatus.enum';
import type { ISuggestionByPR } from '@libs/platformData/domain/pullRequests/interfaces/pullRequests.interface';
import { isAnalyzerSuggestion } from '@libs/code-review/infrastructure/analyzers/analyzer-findings-to-suggestions';
import { isTeamInstructionsSource } from '@libs/code-review/infrastructure/agents/core/convention-check';
import type { KnowledgeRepositorySource } from '@libs/code-review/infrastructure/agents/knowledge/base-branch-reader';
import { parseKnowledgeSourcePath } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import type { DedupGroup } from '@libs/code-review/infrastructure/agents/engine/prefer-analyzer-keep';
import type { CustomAgentCliRun } from '@libs/code-review/infrastructure/agents/review-agent.contract';

/**
 * How a custom agent's findings reach the PR (#2172): its own severity floor,
 * comment limit, fix policy and format.
 * Every helper leaves findings without a `customAgent` stamp untouched.
 */

type Finding = Partial<CodeSuggestion>;
export type CustomAgentsById = ReadonlyMap<string, CustomAgentConfig>;

export function indexCustomAgents(
    agents: readonly CustomAgentConfig[] | undefined,
): Map<string, CustomAgentConfig> {
    return new Map((agents ?? []).map((agent) => [agent.id, agent]));
}

export function isCustomAgentFinding(s: Finding): boolean {
    return !!s.customAgent?.id;
}

const SEVERITY_RANK: Record<string, number> = {
    [SeverityLevel.CRITICAL]: 0,
    [SeverityLevel.HIGH]: 1,
    [SeverityLevel.MEDIUM]: 2,
    [SeverityLevel.LOW]: 3,
};

const rankOf = (severity?: string): number =>
    SEVERITY_RANK[(severity || '').toLowerCase()] ?? SEVERITY_RANK.medium;

/**
 * The agent's own severity floor, when it set one: true keeps the finding,
 * false drops it. Undefined when the team's global filter decides.
 */
export function customAgentSeverityVerdict(
    s: Finding,
    agents: CustomAgentsById,
): boolean | undefined {
    if (!isCustomAgentFinding(s)) {
        return undefined;
    }
    const minSeverity = agents.get(s.customAgent.id)?.presentation?.minSeverity;
    if (!minSeverity) {
        return undefined;
    }
    return rankOf(s.severity) <= rankOf(minSeverity);
}

export function hasCustomAgentSeverityFloor(agents: CustomAgentsById): boolean {
    return [...agents.values()].some((a) => !!a.presentation?.minSeverity);
}

/**
 * Keeps each agent's `maxComments` most severe findings. The rest are kept
 * as discarded by quantity, with a reason that keeps them out of the
 * fallback comments (create-file-comments posts quantity discards when a
 * line comment fails).
 */
export function capCustomAgentComments(
    suggestions: Finding[],
    agents: CustomAgentsById,
): { kept: Finding[]; overflow: Finding[] } {
    const keptByAgent = new Map<string, Set<Finding>>();
    for (const [id, agent] of agents) {
        const max = agent.presentation?.maxComments;
        if (!max) {
            continue;
        }
        const own = suggestions.filter((s) => s.customAgent?.id === id);
        if (own.length <= max) {
            continue;
        }
        const ranked = own
            .map((s, i) => ({ s, i }))
            .sort(
                (a, b) =>
                    rankOf(a.s.severity) - rankOf(b.s.severity) || a.i - b.i,
            )
            .slice(0, max)
            .map(({ s }) => s);
        keptByAgent.set(id, new Set(ranked));
    }

    const kept: Finding[] = [];
    const overflow: Finding[] = [];
    for (const s of suggestions) {
        const cap = s.customAgent?.id
            ? keptByAgent.get(s.customAgent.id)
            : undefined;
        if (!cap || cap.has(s)) {
            kept.push(s);
            continue;
        }
        overflow.push({
            ...s,
            priorityStatus: PriorityStatus.DISCARDED_BY_QUANTITY,
            deliveryStatus: DeliveryStatus.NOT_SENT,
            notSentReason: 'custom-agent-max-comments',
        });
    }
    return { kept, overflow };
}

/** `suggestedFix: 'never'` publishes the finding without its code. Returns how many it stripped. */
export function stripCustomAgentFixes(
    suggestions: Finding[],
    agents: CustomAgentsById,
): number {
    let stripped = 0;
    for (const s of suggestions) {
        if (!isCustomAgentFinding(s) || !s.improvedCode) {
            continue;
        }
        if (
            agents.get(s.customAgent.id)?.presentation?.suggestedFix === 'never'
        ) {
            s.improvedCode = '';
            stripped++;
        }
    }
    return stripped;
}

/** The agent's writing instructions, which replace the team's for its findings. */
export function customAgentWriting(
    s: Finding,
    agents: CustomAgentsById,
): string | undefined {
    if (!isCustomAgentFinding(s)) {
        return undefined;
    }
    const writing = agents.get(s.customAgent.id)?.presentation?.writing?.trim();
    return writing || undefined;
}

/**
 * A custom agent finding inside the agent's lane: it applies the team rule
 * the agent was asked for, and quotes it.
 */
export function isCustomAgentLaneFinding(s: Finding): boolean {
    return (
        isCustomAgentFinding(s) &&
        s.kind === 'convention' &&
        !!s.source?.quote?.trim()
    );
}

/**
 * Picks the survivor of a dedup group a custom agent shares with native
 * findings. The agent's finding keeps the group only inside its lane (see
 * isCustomAgentLaneFinding): the team asked that agent for that rule, so its
 * tag and wording are the ones the PR shows. A bug the agent reported outside
 * its instructions takes no credit: the generalist's finding stays, or gets
 * the group back. A scanner finding keeps the group (see preferAnalyzerKeep),
 * since it carries a proof the agent's does not.
 */
export function preferCustomAgentKeep(
    groups: DedupGroup[],
    suggestions: Finding[],
): DedupGroup[] {
    const at = (index: number): Finding | undefined =>
        Number.isInteger(index) && index >= 0 && index < suggestions.length
            ? suggestions[index]
            : undefined;

    return groups.map((group) => {
        const keep = at(group.keep);
        if (
            !keep ||
            isCustomAgentLaneFinding(keep) ||
            isAnalyzerSuggestion(keep)
        ) {
            return group;
        }
        const duplicates = group.duplicates ?? [];
        const firstDuplicate = (test: (s: Finding) => boolean) =>
            duplicates.find((index) => {
                const s = at(index);
                return !!s && test(s);
            });
        const promoted =
            firstDuplicate(isCustomAgentLaneFinding) ??
            (isCustomAgentFinding(keep)
                ? firstDuplicate((s) => !isCustomAgentFinding(s))
                : undefined);
        if (promoted === undefined) {
            return group;
        }
        return {
            keep: promoted,
            duplicates: [
                group.keep,
                ...duplicates.filter((index) => index !== promoted),
            ],
        };
    });
}

/**
 * Takes a custom agent's own findings back out of a dedup group when they sit
 * on code that does not overlap. The agent already merged what it saw as one
 * problem; two findings it kept apart on different code are two problems (a
 * duplicate-code agent reports each clone pair once), however alike their
 * wording reads to the dedup model. Findings on overlapping lines, and
 * findings of different agents or native ones, still merge. A taken-out index
 * is left unclassified, which the dedup keeps as unique.
 */
export function keepOwnFindingsApart(
    groups: DedupGroup[],
    suggestions: Finding[],
): DedupGroup[] {
    const at = (index: number): Finding | undefined =>
        Number.isInteger(index) && index >= 0 && index < suggestions.length
            ? suggestions[index]
            : undefined;
    const overlaps = (a: Finding, b: Finding): boolean => {
        if (a.relevantFile !== b.relevantFile) return false;
        const aStart = Number(a.relevantLinesStart) || 0;
        const bStart = Number(b.relevantLinesStart) || 0;
        const aEnd = Math.max(aStart, Number(a.relevantLinesEnd) || aStart);
        const bEnd = Math.max(bStart, Number(b.relevantLinesEnd) || bStart);
        return aStart <= bEnd && bStart <= aEnd;
    };

    return groups.flatMap((group) => {
        const keep = at(group.keep);
        if (!keep || !group.duplicates?.length) {
            return [group];
        }
        // The finding each agent's other findings in the group must overlap.
        // Under a custom agent's keep, only that agent's own findings are
        // checked, against the keep. Under a native keep (an off-lane agent
        // does not take the group), each agent keeps the finding on the
        // keep's code, or its first one, merged; the rest go apart.
        const anchors = new Map<string, Finding>();
        if (isCustomAgentFinding(keep)) {
            anchors.set(keep.customAgent.id, keep);
        } else {
            const own = group.duplicates
                .map(at)
                .filter((s): s is Finding => !!s && isCustomAgentFinding(s));
            for (const s of [...own.filter((f) => overlaps(f, keep)), ...own]) {
                if (!anchors.has(s.customAgent.id)) {
                    anchors.set(s.customAgent.id, s);
                }
            }
        }
        const duplicates = group.duplicates.filter((index) => {
            const s = at(index);
            if (!s || !isCustomAgentFinding(s)) return true;
            const anchor = anchors.get(s.customAgent.id);
            return !anchor || anchor === s || overlaps(s, anchor);
        });
        if (duplicates.length === group.duplicates.length) return [group];
        // Emptied by this split: nothing left to merge into the keep.
        return duplicates.length ? [{ ...group, duplicates }] : [];
    });
}

/**
 * The team rule a convention finding applies, for the comment: the guide it
 * was quoted from and the rule's own words. Appended after the formatter,
 * which rewrites the body and would paraphrase or drop it. Empty for any
 * other finding.
 */
export function ruleCitation(s: Finding, sources?: RuleSources): string {
    const quote = s.kind === 'convention' ? s.source?.quote?.trim() : '';
    if (!quote) return '';
    const file = s.source?.file?.trim() ?? '';
    const other = otherRepositoryOf(file, sources);
    const named = `\`${file}\``;
    const where = isTeamInstructionsSource(file)
        ? "agent's instructions"
        : other?.url
          ? `[${named}](${other.url})`
          : named;
    // A rule kept in a private repository is not copied into a comment on a
    // public one: the comment names the file, and whoever can read it opens
    // it. The quote was still checked against it. Fails closed: the quote is
    // kept only when the rules repository is known public or the reviewed
    // one is known private.
    if (
        other &&
        other.source.visibility !== 'public' &&
        sources?.reviewedIsPublic !== false
    ) {
        return `\n\n**Rule**: ${where}`;
    }
    const quoted = quote
        .split(/\r?\n/)
        .map((line) => `> ${line}`)
        .join('\n');
    return `\n\n**Rule** (${where}):\n${quoted}`;
}

/** The other repositories a review read skills and docs from, to cite a
 *  rule of one of them. */
export interface RuleSources {
    sources: readonly KnowledgeRepositorySource[];
    platform?: PlatformType | string;
    /** The reviewed repository is public: a private rule is not quoted. */
    reviewedIsPublic?: boolean;
}

function otherRepositoryOf(
    file: string,
    sources: RuleSources | undefined,
): { source: KnowledgeRepositorySource; url?: string } | undefined {
    const parsed = parseKnowledgeSourcePath(file);
    if (!parsed || !sources) return undefined;
    const source = sources.sources.find(
        (entry) =>
            entry.fullName.toLowerCase() === parsed.repository.toLowerCase(),
    );
    if (!source) return undefined;
    return {
        source,
        url: repositoryFileUrl(source, parsed.path, sources.platform),
    };
}

/** Link to a file of another repository at the ref it was read on, for the
 *  providers whose file URLs are known; undefined otherwise. */
export function repositoryFileUrl(
    source: Pick<KnowledgeRepositorySource, 'httpUrl' | 'ref'>,
    path: string,
    platform: PlatformType | string | undefined,
): string | undefined {
    const base = (source.httpUrl ?? '')
        .replace(/\.git$/, '')
        .replace(/\/+$/, '');
    if (!/^https:\/\//.test(base)) return undefined;
    const ref = encodeURIComponent(source.ref).replace(/%2F/g, '/');
    const file = path
        .split('/')
        .map((segment) => encodeURIComponent(segment))
        .join('/');
    switch (platform) {
        case PlatformType.GITHUB:
            return `${base}/blob/${ref}/${file}`;
        case PlatformType.GITLAB:
            return `${base}/-/blob/${ref}/${file}`;
        case PlatformType.BITBUCKET: {
            if (/^https:\/\/bitbucket\.org\//.test(base)) {
                return `${base}/src/${ref}/${file}`;
            }
            // Data Center clones at `/scm/<project>/<repo>`; files are
            // browsed at `/projects/<project>/repos/<repo>/browse`.
            const dataCenter = /^(https:\/\/.+?)\/scm\/([^/]+)\/([^/]+)$/.exec(
                base,
            );
            return dataCenter
                ? `${dataCenter[1]}/projects/${dataCenter[2]}/repos/${dataCenter[3]}/browse/${file}?at=${ref}`
                : undefined;
        }
        case PlatformType.FORGEJO:
            return `${base}/src/branch/${ref}/${file}`;
        case PlatformType.AZURE_REPOS:
            return `${base}?path=/${file}&version=GB${ref}`;
        default:
            return undefined;
    }
}

/** Lines of CLI output a finding cites as proof, at most this many per CLI. */
const MAX_EVIDENCE_LINES = 5;

/**
 * The lines of the agent's CLI output that name the finding's file, by CLI:
 * what the tool reported about it. A path printed with its directories names
 * the file only when one ends with the other (relative to a subfolder or
 * absolute); a bare file name, as tools that group by folder print it, names
 * any file of that name. Repeated runs of the same call add no line twice.
 */
export function cliEvidence(
    s: Finding,
    runs: readonly CustomAgentCliRun[] = [],
): Array<{ cli: string; lines: string[] }> {
    const file = (s.relevantFile ?? '').replace(/^\.\//, '');
    const base = file.split('/').pop();
    if (!base || !s.customAgent?.id) return [];
    const token = new RegExp(
        `^(?:(.*)/)?${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?::.*)?$`,
    );
    const namesFile = (line: string) =>
        line.split(/\s+/).some((word) => {
            const m = word.match(token);
            if (!m) return false;
            const dir = (m[1] ?? '').replace(/^\.\//, '');
            if (!dir) return true;
            const printed = `${dir}/${base}`;
            return (
                `/${file}`.endsWith(`/${printed}`) ||
                printed.endsWith(`/${file}`)
            );
        });
    const byCli = new Map<string, string[]>();
    for (const run of runs) {
        if (run.agentId !== s.customAgent.id) continue;
        const lines = byCli.get(run.cli) ?? [];
        for (const raw of run.output.split(/\r?\n/)) {
            // eslint-disable-next-line no-control-regex
            const line = raw.replace(/\u001b\[[0-9;]*m/g, '').trim();
            if (
                line &&
                namesFile(line) &&
                !lines.includes(line) &&
                lines.length < MAX_EVIDENCE_LINES
            ) {
                lines.push(line);
            }
        }
        if (lines.length) byCli.set(run.cli, lines);
    }
    return [...byCli].map(([cli, lines]) => ({ cli, lines }));
}

/**
 * CLI output as a fenced block: what the tool printed, shown as data. The
 * fence is longer than any backtick run in the lines, so none closes it, and
 * nothing inside renders as markdown, HTML or a mention.
 */
function fencedOutput(lines: string[]): string {
    const longest = Math.max(
        0,
        ...lines.flatMap((line) =>
            (line.match(/`+/g) ?? []).map((run) => run.length),
        ),
    );
    const fence = '`'.repeat(Math.max(3, longest + 1));
    return `${fence}text\n${lines.join('\n')}\n${fence}`;
}

/**
 * What a custom agent finding's comment cites, appended after the formatter:
 * the CLI output that names its file, and the team rule it applies. A rule
 * quoted from the agent's own instructions is how the agent was told to
 * review, not proof, so it is left out when the CLI output is there.
 */
export function findingCitation(
    s: Finding,
    runs: readonly CustomAgentCliRun[] = [],
    sources?: RuleSources,
): string {
    const evidence = cliEvidence(s, runs)
        .map(
            ({ cli, lines }) =>
                `\n\n**Evidence** (\`${cli}\` output):\n${fencedOutput(lines)}`,
        )
        .join('');
    const fromInstructions = isTeamInstructionsSource(s.source?.file ?? '');
    return `${evidence}${evidence && fromInstructions ? '' : ruleCitation(s, sources)}`;
}

/**
 * Agents with `format: 'single-comment'` publish their findings as one
 * PR-level comment instead of inline. Returns the inline rest, one
 * PR-level entry per such agent, and the grouped findings, each stamped
 * with the id of the PR-level entry that carries it (#2964).
 */
export function collectSingleComments(
    suggestions: Finding[],
    agents: CustomAgentsById,
): { inline: Finding[]; prLevel: ISuggestionByPR[]; grouped: Finding[] } {
    const byAgent = new Map<string, Finding[]>();
    const inline: Finding[] = [];
    for (const s of suggestions) {
        const agent = s.customAgent?.id
            ? agents.get(s.customAgent.id)
            : undefined;
        if (agent?.presentation?.format !== 'single-comment') {
            inline.push(s);
            continue;
        }
        if (!byAgent.has(agent.id)) {
            byAgent.set(agent.id, []);
        }
        byAgent.get(agent.id)!.push(s);
    }

    const prLevel: ISuggestionByPR[] = [];
    const grouped: Finding[] = [];
    for (const [id, findings] of byAgent) {
        const comment = buildSingleComment(agents.get(id)!, findings);
        prLevel.push(comment);
        grouped.push(
            ...findings.map((s) => ({ ...s, singleCommentId: comment.id })),
        );
    }
    return { inline, prLevel, grouped };
}

/**
 * The findings of `single-comment` agents as they are stored with the file
 * suggestions: `SENT_IN_SINGLE_COMMENT` when the PR-level comment that
 * carries them was posted, not sent otherwise. They get no `comment` of their own, so no
 * thread is resolved and no reaction is read on their behalf (#2964).
 */
export function storedSingleCommentFindings(
    findings: readonly Finding[],
    prLevelResults: readonly CommentResult[] | undefined,
): Finding[] {
    const delivered = new Set(
        (prLevelResults ?? [])
            .filter((r) => r?.deliveryStatus === DeliveryStatus.SENT)
            .map((r) => r?.comment?.suggestion?.id)
            .filter(Boolean),
    );
    return findings.map((s) =>
        s.singleCommentId && delivered.has(s.singleCommentId)
            ? {
                  ...s,
                  priorityStatus: PriorityStatus.PRIORITIZED,
                  deliveryStatus: DeliveryStatus.SENT_IN_SINGLE_COMMENT,
              }
            : {
                  ...s,
                  priorityStatus: PriorityStatus.PRIORITIZED,
                  deliveryStatus: DeliveryStatus.NOT_SENT,
                  notSentReason: 'custom-agent-single-comment-not-sent',
              },
    );
}

function buildSingleComment(
    agent: CustomAgentConfig,
    findings: Finding[],
): ISuggestionByPR {
    const ordered = [...findings].sort(
        (a, b) => rankOf(a.severity) - rankOf(b.severity),
    );
    // An agent with its own writing instructions sets how its comments read,
    // and the formatter already wrote its findings that way. The comment then
    // adds no English words of its own: no "finding" heading and no severity
    // names, which the order (most severe first) and the comment's severity
    // badge already carry.
    const ownVoice = !!agent.presentation?.writing?.trim();
    const items = ordered.map((s, i) => {
        const location = s.relevantFile
            ? s.relevantLinesStart
                ? `\`${s.relevantFile}:${s.relevantLinesStart}\``
                : `\`${s.relevantFile}\``
            : '';
        const severity =
            s.severity && !ownVoice ? ` (${s.severity.toLowerCase()})` : '';
        const title =
            s.oneSentenceSummary?.trim() || (ownVoice ? '' : 'Finding');
        const head = title
            ? `**${title}**${location ? ` — ${location}` : ''}`
            : location;
        const body = (s.suggestionContent || '').trim();
        return `${i + 1}. ${head}${severity}${body ? `\n\n   ${body.replace(/\n/g, '\n   ')}` : ''}`;
    });
    const count = findings.length;
    const summary = ownVoice
        ? `${agent.name} (${count})`
        : `${agent.name}: ${count} finding${count === 1 ? '' : 's'} in this pull request`;
    const content = items.join('\n\n');

    return {
        id: crypto.randomUUID(),
        suggestionContent: content,
        fullExplanation: content,
        oneSentenceSummary: summary,
        label: LabelType.CUSTOM_AGENT,
        severity: (ordered[0]?.severity?.toLowerCase() ||
            SeverityLevel.MEDIUM) as SeverityLevel,
        deliveryStatus: DeliveryStatus.NOT_SENT,
        customAgent: {
            id: agent.id,
            name: agent.name,
            color: agent.presentation?.tag?.color,
        },
    };
}
