/**
 * The one door for advice text. Deep Scan must never order a step that cannot
 * be undone (remove, delete, rewrite history, rotate, revoke, narrow, drop a
 * permission) unless the scan holds the evidence that the step is needed. A
 * builder of user-facing fix or review text passes its sentence through
 * `adviceText`; without evidence the order is replaced by what was not
 * checked and where to look.
 */

/** The steps that cannot be undone, or can break a path that works. */
const DESTRUCTIVE_VERBS: { id: string; word: string }[] = [
    { id: 'remove', word: 'remove' },
    { id: 'delete', word: 'delete' },
    { id: 'drop', word: 'drop' },
    { id: 'rewrite-history', word: 'rewrite (?:the |its |git )?history' },
    { id: 'rewrite-history', word: 'filter-(?:repo|branch)' },
    { id: 'rotate', word: 'rotate' },
    { id: 'revoke', word: 'revoke|deactivate' },
    { id: 'narrow', word: 'narrow' },
    { id: 'disable', word: 'disable' },
    { id: 'tighten', word: 'tighten' },
];

/** A sentence behind one of these says when the step applies: it is not an order. */
const CONDITION =
    /\bif\b|\bunless\b|\bdid not (?:open|check|trace|read)\b|\bnot (?:traced|checked)\b|\bonly after\b|\bwhen it holds\b/i;

/** Verbs at the start of a sentence or clause, or after then / and / or / first. */
const VERB_AT_CLAUSE = DESTRUCTIVE_VERBS.map(({ id, word }) => ({
    id,
    re: new RegExp(
        '(?:^|[;:,]\\s*|\\b(?:then|and|or|first|next)\\s+)(?:' + word + ')\\b',
        'i',
    ),
}));

const HISTORY_TOOL = /\bfilter-(?:repo|branch)\b/i;

const sentencesOf = (text: string) =>
    String(text)
        .split(/\n+|(?<=[.!?])\s+(?=[A-Z0-9"'(])/)
        .map((s) => s.trim())
        .filter(Boolean);

/** The destructive steps a text orders with no condition in front: empty when none. */
export function findUnconditionalOrders(text: string): string[] {
    const found = new Set<string>();
    for (const sentence of sentencesOf(text)) {
        if (CONDITION.test(sentence)) continue;
        // A history rewrite names its tool: it is an order wherever it stands.
        if (HISTORY_TOOL.test(sentence)) found.add('rewrite-history');
        for (const { id, re } of VERB_AT_CLAUSE) {
            const m = re.exec(sentence);
            if (!m) continue;
            // "do not remove" and "never delete" are not orders.
            if (
                /\b(?:not|never|no longer|without|n't)\s+(?:\w+\s+)?$/i.test(
                    sentence.slice(
                        0,
                        m.index + m[0].length - m[0].trim().length,
                    ),
                )
            )
                continue;
            found.add(id);
        }
    }
    return [...found];
}

export type AdviceEvidence = {
    /** What shows the step is needed: a stored field, or the rule itself. */
    kind: 'stored' | 'static';
    ref: string;
};

export type AdviceInput = {
    text: string;
    /** The text orders a step that cannot be undone, even if the guard cannot tell. */
    order?: 'destructive';
    evidence?: AdviceEvidence;
    /** What Kodus did not check, for the fallback. */
    unchecked?: string;
    /** Where the person should look, for the fallback. */
    check?: string;
};

/**
 * The text as written when it holds no unconditional destructive order or
 * the scan holds the evidence for it; otherwise `Not checked: X. Look at: Y.`
 */
export function adviceText(input: AdviceInput): string {
    const orders =
        input.order === 'destructive' ||
        findUnconditionalOrders(input.text).length > 0;
    if (!orders || input.evidence) return input.text;
    return (
        'Not checked: ' +
        (input.unchecked ?? 'whether this step is needed') +
        '. Look at: ' +
        (input.check ?? 'the file or setting named in this row') +
        '.'
    );
}

/** Throws when the text orders a destructive step and no evidence backs it. */
export function assertNoUnconditionalOrder(
    text: string,
    evidence?: AdviceEvidence,
): void {
    if (evidence) return;
    const orders = findUnconditionalOrders(text);
    if (orders.length)
        throw new Error(
            'Advice orders a step with no evidence (' +
                orders.join(', ') +
                '): ' +
                text.slice(0, 80),
        );
}

/**
 * Rules whose trigger is itself the evidence for the order they give. One
 * entry per `<table>.<key>`, each with the reason. Everything else must read
 * as a condition, or goes through `adviceText` with evidence.
 */
export const STATIC_EVIDENCE: Record<string, string> = {
    'AGENT_RULES.mcp-literal-secret':
        'Kodus read the exact line: a literal secret in a config file. The step removes only that value.',
    'AGENT_RULES.agent-file-secret':
        'Kodus read the exact line: a literal credential in an instruction or skill file.',
    'AGENT_RULES.workflow-static-cloud-key':
        'Kodus read the workflow: a deploy job passes a stored cloud key from secrets. The text orders the keyless sign-in first, one deploy to check it, and only then the delete.',
    'AGENT_RULES.hidden-instructions':
        'Kodus read the exact characters: invisible text has no working use in an instruction file.',
    'AGENT_RULES.agent-metadata-address':
        'Kodus read the exact line: the config reaches the cloud metadata address.',
    'SECRET_RULES.repository-secret-live':
        'The provider answered that the key works today: the trigger is the evidence.',
    'SENSITIVE_RULES.credential-file':
        'The file name says it is a credential file of a kind that holds secrets by design.',
};

/** Sentences of an LLM review that order a step: replaced, never kept as written. */
export function guardReviewProse(
    text: string,
    unchecked: string,
    check: string,
): string {
    const out: string[] = [];
    let replaced = false;
    for (const sentence of sentencesOf(text)) {
        if (findUnconditionalOrders(sentence).length === 0) out.push(sentence);
        else if (!replaced) {
            out.push(adviceText({ text: sentence, unchecked, check }));
            replaced = true;
        }
    }
    return out.join(' ');
}

const TABLE_OF_PREFIX: Record<string, string> = {
    agent: 'AGENT_RULES',
    container: 'CONTAINER_RULES',
    secret: 'SECRET_RULES',
    terraform: 'TERRAFORM_RULES',
};

/** The fix of a rule table entry: kept as written when it is a condition or its rule is on the static list. */
export function ruleAdvice(prefix: string, rule: string, text: string): string {
    const reason =
        STATIC_EVIDENCE[(TABLE_OF_PREFIX[prefix] ?? prefix) + '.' + rule];
    return adviceText({
        text,
        ...(reason
            ? { evidence: { kind: 'static' as const, ref: reason } }
            : {}),
    });
}

/** Advice for something the scan observed in a connected account or a read file: the observation is the evidence. */
export const observedAdvice = (text: string) =>
    adviceText({
        text,
        evidence: {
            kind: 'static',
            ref: 'observed in the account or file read',
        },
    });
