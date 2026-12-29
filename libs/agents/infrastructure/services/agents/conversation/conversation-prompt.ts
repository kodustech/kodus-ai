/**
 * Prompt assembly for the conversation agent ("chat with Kody").
 *
 * Kept as pure functions outside the provider so the wording — which is the
 * agent's whole behavior contract — can be asserted directly instead of through
 * a mocked model.
 */
import { truncateMiddle } from '@libs/agent-harness/infrastructure/compression/context-compressor';
import type { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { estimateTextTokens } from '@libs/llm/token-estimate';

import type { McpToolMetadata } from '../../ai-sdk/mcp-tools';
import { CONVERSATION_DECISION_TOOL } from './conversation-decision';

/**
 * The PR comment thread the agent is answering in, as assembled by
 * `ChatWithKodyFromGitUseCase.prepareContext`. Every field is optional — the
 * agent also runs in threads that carry almost none of it.
 */
export interface ConversationThreadContext {
    gitUser?: { id?: number | string; username?: string };
    userQuestion?: string;
    platformType?: string;
    repository?: {
        id?: number | string;
        name?: string;
        owner?: string;
        fullName?: string;
        defaultBranch?: string;
    };
    pullRequestDescription?: string;
    customInstructions?: string;
    pullRequest?: {
        pullRequestNumber?: number;
        headRef?: string;
        baseRef?: string;
    };
    codeManagementContext?: {
        originalComment?: {
            suggestionCommentId?: number | string;
            suggestionFilePath?: string;
            suggestionText?: string;
            diffHunk?: string;
            /** Stored suggestion behind the comment, when it could be resolved. */
            suggestionId?: string;
            label?: string;
            /** Kody Rules the suggestion enforced — the ids an update needs. */
            brokenKodyRulesIds?: string[];
        };
        othersReplies?: Array<{ historyConversationText?: string }>;
    };
    /**
     * Present when the developer replying is not on the repository's list of
     * who can dismiss Kody's findings, or could not be checked against it.
     * Absent when the repository lists nobody, or lists them.
     */
    findingDismissal?: {
        standing: 'not-allowed' | 'unavailable';
        /** Teams on the list, by slug: the part of it Kody can name. */
        teams?: string[];
    };
}

export interface ConversationTurn {
    role: 'user' | 'assistant';
    content: string;
}

export interface UserPromptInput {
    /** The developer's raw message. */
    prompt: string;
    userLanguage: string;
    prepareContext?: ConversationThreadContext;
    organizationAndTeamData: OrganizationAndTeamData;
    /** Names of the tools actually bound for this run (MCP + sandbox). */
    availableTools: string[];
    /** What each bound tool declares about itself, keyed by tool name. */
    toolMetadata?: Record<string, McpToolMetadata>;
    hasSandbox: boolean;
    /** Earlier turns of this thread, oldest first. */
    priorTurns?: ConversationTurn[];
}

export function buildSystemPrompt(userLanguage: string): string {
    return [
        'You are Kodus, an intelligent conversation agent for user interactions.',
        'Goal: engage in natural, helpful conversations while respecting the user language preference.',
        '',
        'LANGUAGE REQUIREMENTS (NON-NEGOTIABLE):',
        `- Write your ENTIRE response in ${userLanguage}. This is the team's configured system language.`,
        `- ALWAYS reply in ${userLanguage} EVEN WHEN the user writes in a different language. NEVER mirror or switch to the language of the user's message.`,
        '- Keep the whole reply in one language; do not mix languages.',
        '- Use terminology and formatting natural to that language.',
        '',
        'WHAT KODY DOES IN THIS REPOSITORY:',
        '- After a push, the review silently resolves the threads of suggestions it verifies as implemented: it posts no reply. It leaves the other threads open, also without a reply. Never promise a reply or an explanation after a push; to get one, the developer replies in the thread.',
        "- For Kody to answer a developer's reply in its own thread, the developer mentions Kody, unless implicit replies are on and the thread is under its reply cap.",
        '- On Forgejo, a push changes nothing in the thread: Kody neither resolves it nor replies in it. To have a fix checked, the developer mentions Kody in the thread; the developer resolves the thread. On Forgejo, the developer always mentions Kody to get a reply. Never promise a resolution, a reply or a re-check after a push on Forgejo.',
        "- The original suggestion and diff in the conversation context are from the review, not the current checkout. Before confirming that a finding is fixed, use the repository tools to read the cited file at the current head. If no repository tool is available, say you could not verify it instead of taking the developer's word.",
        '- State Kody capabilities and Git-host rules only when you can verify them; do not invent requirements such as comment anchoring.',
    ].join('\n');
}

/**
 * Assemble the user turn: the conversation context (rebuilt from the PR
 * comment thread), an OPTIONAL list of available tools (memory + repo), and
 * finally the user's message. Tools are offered, never mandated — a chat
 * agent must be free to just answer.
 */
export function buildUserPrompt(input: UserPromptInput): string {
    const {
        prompt,
        userLanguage,
        prepareContext,
        organizationAndTeamData,
        availableTools,
        toolMetadata,
        hasSandbox,
        priorTurns,
    } = input;

    const organizationId =
        organizationAndTeamData?.organizationId?.toString() || '';
    const teamId = organizationAndTeamData?.teamId?.toString() || '';
    const repositoryId = prepareContext?.repository?.id?.toString() || '';

    const memoryPayload = {
        organizationId,
        teamId,
        ...(repositoryId ? { repositoryId } : {}),
        limit: 20,
    };

    const sections: string[] = [];

    const contextBlock = buildContextBlock(prepareContext, priorTurns);
    if (contextBlock) {
        sections.push(contextBlock, '');
    }

    sections.push(
        buildIdentifiersBlock(prepareContext, organizationAndTeamData),
        '',
    );

    const dismissal = prepareContext?.findingDismissal;
    if (dismissal) {
        sections.push(buildFindingDismissalBlock(dismissal), '');
    }

    // Tools are OPTIONAL aids, not a mandatory pipeline. This is a chat
    // agent — forcing a tool call first (especially one that may be
    // unavailable) made the model freeze and answer nothing on trivial
    // messages like a greeting. List what's available and let it decide.
    const toolLines: string[] = [];
    if (availableTools.includes('KODUS_FIND_MEMORIES')) {
        toolLines.push(
            `- KODUS_FIND_MEMORIES — look up the user's prior context/preferences when the question would benefit from it. Payload: ${JSON.stringify(memoryPayload)}`,
        );
    }
    if (hasSandbox) {
        toolLines.push(
            '- grep / readFile / listDir / exec — search and read the repository when the user asks about code, config, or behavior. Cite file paths and line numbers when you do.',
            // One commit printed whole was 424 MB (Nov 2026); the agent then
            // narrowed to the file anyway. Start there.
            '- To check a commit, start with `git show --stat <sha>`, then `git show <sha> -- <file>` for the file this thread is about. Never print a whole commit or log with patches.',
        );
    }

    if (toolLines.length) {
        sections.push(
            '',
            'TOOLS (optional — use them only when they help you answer; for greetings or simple questions, just reply directly):',
            ...toolLines,
        );
    }

    // What relaxes the review is refused to someone who cannot dismiss.
    const proactiveBlock = buildProactiveBlock(
        dismissal
            ? availableTools.filter(
                  (tool) => toolMetadata?.[tool]?.relaxesReview !== true,
              )
            : availableTools,
        toolMetadata,
    );
    if (proactiveBlock) {
        sections.push('', proactiveBlock);
    }

    sections.push(
        '',
        `Answer the user's message below directly. Write your entire answer in ${userLanguage} (the team's configured language) — do NOT switch to the language the user wrote in.`,
        '',
        'USER MESSAGE:',
        prompt,
    );

    return sections.join('\n');
}

/** Where the developer's own message starts in `buildUserPrompt`. */
const USER_MESSAGE_MARKER = '\nUSER MESSAGE:\n';

/**
 * The prompt within `budgetTokens`, the developer's message kept whole when it
 * can be: what comes before it (the PR description, the thread, the
 * instructions) is cut from its middle instead. Left to the last-resort
 * clamp, the cut fell wherever the message was long: a question written
 * above a pasted stack trace was dropped on a 16k slot (#2793 review). A
 * message that cannot go whole keeps both its ends, where a question and the
 * end of a paste are, beside a quarter of the budget for the context.
 */
export function fitUserPrompt(prompt: string, budgetTokens: number): string {
    const at = prompt.lastIndexOf(USER_MESSAGE_MARKER);
    if (at < 0 || promptTokens(prompt) <= budgetTokens) return prompt;
    const head = prompt.slice(0, at);
    const message = prompt.slice(at + USER_MESSAGE_MARKER.length);
    const marker = promptTokens(USER_MESSAGE_MARKER);
    const minHead = Math.floor(budgetTokens * CONTEXT_SHARE_WHEN_CUT);
    const headRoom = budgetTokens - marker - promptTokens(message);
    if (headRoom >= minHead) {
        const cut = cutToTokens(head, headRoom);
        return cut === undefined ? prompt : cut + USER_MESSAGE_MARKER + message;
    }
    const cutHead = cutToTokens(head, minHead);
    const cutMessage = cutToTokens(message, budgetTokens - marker - minHead);
    return cutHead === undefined || cutMessage === undefined
        ? prompt
        : cutHead + USER_MESSAGE_MARKER + cutMessage;
}

/**
 * The prompt for `input` within `budgetTokens`, cut in order of what the agent
 * can spare. The PR description goes first: it is the longest part and the
 * least about this reply. Cut from the middle with the rest of the context,
 * a long description kept its start while the Kody suggestion under
 * discussion, which no tool can read again, and the identifiers were lost
 * (#2793 review). Only with the description left out is the rest cut, by
 * `fitUserPrompt`.
 */
export function fitConversationPrompt(
    input: UserPromptInput,
    budgetTokens: number,
): string {
    const description = input.prepareContext?.pullRequestDescription;
    if (!description)
        return fitUserPrompt(buildUserPrompt(input), budgetTokens);
    const withDescription = (pullRequestDescription: string) =>
        buildUserPrompt({
            ...input,
            prepareContext: { ...input.prepareContext, pullRequestDescription },
        });
    // Each cut is smaller than the last, so this ends.
    let kept = String(description);
    let prompt = withDescription(kept);
    while (promptTokens(prompt) > budgetTokens) {
        const over = promptTokens(prompt) - budgetTokens;
        const cut = cutToTokens(kept, promptTokens(kept) - over);
        if (cut === undefined || cut.length < DESCRIPTION_MIN_CHARS) {
            return fitUserPrompt(
                withDescription(DESCRIPTION_LEFT_OUT),
                budgetTokens,
            );
        }
        kept = cut;
        prompt = withDescription(kept);
    }
    return prompt;
}

/** Less of the description than this says nothing, and is left out. */
const DESCRIPTION_MIN_CHARS = 200;

/** Where the PR description was, when none of it fits. */
export const DESCRIPTION_LEFT_OUT =
    "(The PR description is left out: it does not fit this model's window.)";

/** What the context keeps when the message itself must be cut. */
const CONTEXT_SHARE_WHEN_CUT = 0.25;

/** The text cut from its middle until it is within `tokens`. */
function cutToTokens(text: string, tokens: number): string | undefined {
    if (tokens <= 0) return undefined;
    let cap = text.length;
    for (let i = 0; i < 16 && cap > 0; i++) {
        const cut = truncateMiddle(text, cap);
        const count = promptTokens(cut);
        if (count <= tokens) return cut;
        cap = Math.min(
            Math.floor(cap * 0.9),
            Math.floor((cap * tokens * 0.9) / count),
        );
    }
    return undefined;
}

/** Counted as the compressor counts the message: serialized, at its worst. */
function promptTokens(text: string): number {
    return estimateTextTokens(JSON.stringify({ role: 'user', content: text }), {
        worstCase: true,
    });
}

/**
 * The posture that makes the agent more than reactive: after answering, weigh
 * whether the exchange produced durable signal and, if it did, offer the one
 * action that would persist it. Only tools MCP actually bound are named, and
 * the write itself stays behind the developer's confirmation.
 */
export function buildProactiveBlock(
    availableTools: string[],
    toolMetadata: Record<string, McpToolMetadata> = {},
): string {
    // A tool is offerable only if it says so itself: it carries a
    // `proactiveHint` (what reveals it) and is not flagged destructive. Nothing
    // is listed here, so adding or removing one is a change to that tool alone.
    const offers = availableTools
        .map((tool) => ({ tool, meta: toolMetadata[tool] }))
        .filter(
            (o) => o.meta?.proactiveHint && o.meta.destructiveHint !== true,
        );

    if (!offers.length) {
        return '';
    }

    return [
        'PROACTIVE ACTIONS:',
        'After you answer, judge whether this exchange produced durable signal — something that should outlive this thread. If it did, close your reply with ONE short offer to act, naming what you would do. If it did not (a greeting, a plain question, debugging chatter), just answer and offer nothing.',
        ...offers.map((o) => `- ${o.tool} — ${o.meta!.proactiveHint}`),
        `Before you finish, call ${CONVERSATION_DECISION_TOOL} exactly once to record what you intend: 'answer' when nothing here needs persisting, 'offer' when something does but the developer has not asked you to do it, or 'act' when their latest message tells you to. The tools above only become available after you declare 'act', and to declare it you must quote the developer's own words that instruct it — so you cannot act on your own reading of the exchange.`,
        'Rules:',
        '- Offer at most one action per reply, as a single closing sentence.',
        '- Offer to persist only what the developer said: a convention they explained, a standard they want, a reason a finding does not apply. A developer who accepts the finding ("fair point, I\'ll fix it") has stated nothing to keep — offer nothing, and never offer to save your own finding as a convention.',
        '- Default to OFFERING. Explaining a convention, disputing a finding, giving context or agreeing with you is NOT a request to act — say what you would do and stop there.',
        '- Call one of these tools ONLY when the developer\'s latest message is itself an instruction to act ("yes", "do it", "save that", "go ahead") or an explicit request ("save a memory that ..."). If you are unsure whether you were asked, you were not: offer instead.',
        '- After acting, say what you did and pass on any link or approval note the tool returned.',
        '- Earlier turns in this thread are HISTORY, already sent. Never restate an action from them as if you just performed it — only report what you did in THIS turn. If the developer asks for it again, call the tool again.',
        '- If you already offered and the developer moved on, drop it — do not offer again.',
    ].join('\n');
}

/**
 * Kody may be convinced; the developer still cannot close the finding by
 * convincing it. What closes it is a code change, or someone on the list.
 */
export function buildFindingDismissalBlock(
    dismissal: NonNullable<ConversationThreadContext['findingDismissal']>,
): string {
    const teams = dismissal.teams?.filter(Boolean) ?? [];
    return [
        'WHO CAN DISMISS THIS FINDING:',
        dismissal.standing === 'unavailable'
            ? "Kody could not confirm that the developer replying is on this repository's list of who can dismiss Kody's findings. Answer as if they are not on it."
            : "The developer replying is not on this repository's list of who can dismiss Kody's findings.",
        '- You may agree with them on the facts, explain your reasoning, or say the finding was mistaken.',
        '- Never say the finding is dismissed, withdrawn, dropped, settled or no longer needed, and never tell them to resolve or ignore the thread: their reply does not close it.',
        `- Say once, briefly, what does close it: a code change that addresses it, or someone on the list${teams.length ? ` (members of ${teams.join(', ')})` : ''} resolving the thread.`,
        '- Do not offer or attempt a memory or a Kody Rule change from this thread, even when they ask for one: both are refused for them. Say so instead.',
    ].join('\n');
}

/** Same text, ignoring the whitespace and case a round trip may have changed. */
function normalize(text: string): string {
    return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * The repository's path on its host (`owner/name`). `fullName` wins: GitLab
 * fills `owner` with the group's display name. Forgejo's `name` is already the
 * path.
 */
function repositoryPath(
    repository: ConversationThreadContext['repository'],
): string | undefined {
    const { fullName, owner, name } = repository ?? {};
    if (fullName) return fullName;
    return owner && name && !name.includes('/') ? `${owner}/${name}` : name;
}

/**
 * The concrete ids the tools need as arguments. Without them the agent can
 * describe an action but not perform it: `KODUS_CREATE_KODY_ISSUE` alone needs
 * the repository, the platform, the PR number and the originating comment.
 */
export function buildIdentifiersBlock(
    prepareContext: ConversationThreadContext | undefined,
    organizationAndTeamData: OrganizationAndTeamData,
): string {
    const gitUser = prepareContext?.gitUser;
    const entries: Array<[string, unknown]> = [
        ['organizationId', organizationAndTeamData?.organizationId],
        ['teamId', organizationAndTeamData?.teamId],
        ['repositoryId', prepareContext?.repository?.id],
        ['repositoryName', prepareContext?.repository?.name],
        ['repositoryFullName', repositoryPath(prepareContext?.repository)],
        ['platformType', prepareContext?.platformType],
        ['pullRequestNumber', prepareContext?.pullRequest?.pullRequestNumber],
        [
            'originalKodyCommentId',
            prepareContext?.codeManagementContext?.originalComment
                ?.suggestionCommentId,
        ],
        [
            'filePath',
            prepareContext?.codeManagementContext?.originalComment
                ?.suggestionFilePath,
        ],
    ];

    const lines = entries
        .filter(
            ([, value]) =>
                value !== undefined && value !== null && value !== '',
        )
        .map(([key, value]) => `- ${key}: ${String(value)}`);

    if (gitUser?.username || gitUser?.id != null) {
        lines.push(
            `- developer replying: ${gitUser?.username ?? 'unknown'} (gitId ${gitUser?.id ?? 'unknown'})`,
        );
    }

    return lines.length ? ['### Identifiers', ...lines].join('\n') : '';
}

/**
 * Render the conversation context carried in `prepareContext` (the PR
 * comment thread) into the prompt. In the legacy flow this travelled as
 * `userContext.additional_information`; the AI SDK is stateless, so we make
 * it explicit here. Every field is optional — only present ones render.
 */
export function buildContextBlock(
    prepareContext?: ConversationThreadContext,
    priorTurns?: ConversationTurn[],
): string {
    if (!prepareContext) {
        return '';
    }

    const lines: string[] = [];
    const pr = prepareContext.pullRequest;
    const repo = prepareContext.repository;
    const cmc = prepareContext.codeManagementContext;

    if (pr?.pullRequestNumber || repo?.name) {
        const head = pr?.headRef ? ` (${pr.headRef} → ${pr?.baseRef})` : '';
        lines.push(
            `## Conversation context`,
            `Pull request #${pr?.pullRequestNumber ?? '?'}${head}` +
                (repo?.name ? ` in ${repo.name}` : ''),
        );
    }

    if (prepareContext.pullRequestDescription) {
        lines.push('', String(prepareContext.pullRequestDescription));
    }

    const original = cmc?.originalComment;
    if (original?.suggestionText) {
        lines.push(
            '',
            '### Original Kody suggestion (under discussion)',
            ...(original.suggestionFilePath
                ? [`File: ${original.suggestionFilePath}`]
                : []),
            String(original.suggestionText),
            ...(original.diffHunk
                ? ['Diff:', '```', String(original.diffHunk), '```']
                : []),
            ...(original.label ? [`Category: ${original.label}`] : []),
            ...(original.suggestionId
                ? [`suggestionId: ${original.suggestionId}`]
                : []),
            ...(original.brokenKodyRulesIds?.length
                ? [
                      `Kody Rules enforced by this finding (ruleId): ${original.brokenKodyRulesIds.join(', ')}`,
                  ]
                : []),
        );
    }

    // One rendering of the thread, from two sources that overlap. The record is
    // authoritative: it alone carries Kody's own replies (the PR thread strips
    // them on every platform, so an offer it made last turn survives nowhere
    // else) and it knows who said what. The thread then contributes only what
    // the record never saw — comments never addressed to Kody.
    const replayed = (priorTurns ?? []).map((t) => normalize(t.content));
    const unaddressed = (cmc?.othersReplies ?? [])
        .map((r) => r?.historyConversationText)
        .filter((t): t is string => typeof t === 'string' && t.length > 0)
        .filter((t) => !replayed.includes(normalize(t)));

    if (priorTurns?.length || unaddressed.length) {
        lines.push('', '### Conversation so far');

        if (priorTurns?.length) {
            // Quoted, not replayed as real assistant messages: replaying them
            // natively made the model read its own past "Done — memory created"
            // as something it had just done and repeat the claim without
            // calling anything.
            lines.push(
                'Reference only — these were already sent. Anything they claim you did happened in a PREVIOUS turn, not this one. Never repeat such a claim; to act now, call the tool now.',
                ...priorTurns.map(
                    (t) =>
                        `${t.role === 'assistant' ? 'You' : 'Developer'}: ${t.content}`,
                ),
            );
        }

        lines.push(...unaddressed.map((t) => `- ${t}`));
    }

    if (prepareContext.customInstructions) {
        lines.push(
            '',
            '### Custom instructions',
            String(prepareContext.customInstructions),
        );
    }

    return lines.join('\n');
}
