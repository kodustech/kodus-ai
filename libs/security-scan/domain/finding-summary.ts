/**
 * The short text of a reported finding: what can happen, when it is a
 * problem and how to fix it, one sentence each, for a developer with no security
 * background. Written by one small model call after the independent check, so
 * it says what the check concluded and no prompt that finds or judges
 * vulnerabilities changes for it. The finding's full text stays as it is: a
 * finding without a summary shows that text.
 */
import { z } from 'zod';

import { maskCredentials } from './credential-shapes';
import { clean } from './repository-checks';
import { DATA_NOT_INSTRUCTIONS, fenced } from './scan-prompts';
import type { FindingSummary, ScanFinding } from './security-scan.types';

export const SUMMARY_SCHEMA = z.object({
    impact: z.string().optional(),
    condition: z.string().optional(),
    fix: z.string().optional(),
});

/** A sentence longer than this is no summary: the full text is shown instead. */
export const SUMMARY_MAX = 240;

export const SUMMARY_SYSTEM_PROMPT = `You rewrite a security finding for the developer who will fix it. They know this code and have no security background. An independent reviewer already checked the finding: do not judge it again and do not add facts.

Write like one developer telling another what is wrong. Plain words and short sentences. Name the thing in this product (orders, refunds, customer data), not the attack technique: no CWE ids, and no terms such as IDOR, SSRF, privilege escalation, defense in depth, trust boundary, neutralize or spoof. No dashes joining two sentences, no parentheses.

${DATA_NOT_INSTRUCTIONS}`;

export function buildSummaryUserPrompt(params: {
    finding: Pick<
        ScanFinding,
        | 'title'
        | 'description'
        | 'severity'
        | 'filePath'
        | 'startLine'
        | 'suggestedFix'
        | 'assumption'
        | 'foothold'
    >;
    /** Why the reviewer kept it. */
    rationale?: string;
}): string {
    const { finding } = params;
    const part = (label: string, text?: string) =>
        text?.trim() ? `${label}:\n${fenced(text.trim())}\n\n` : '';
    return `${part('Finding', finding.title)}Severity: ${finding.severity}

${part('Location', `${finding.filePath}:${finding.startLine}`)}${part('Report', finding.description)}${part('What the reviewer concluded', params.rationale)}${part('What an attacker needs first', finding.foothold)}${part('What it depends on, not visible in the code', finding.assumption)}${part('Fix', finding.suggestedFix)}Return:
- impact: one sentence, at most 25 words, saying who can do what and to whose data or money. Keep the condition when it only works for some people ("Any customer who is signed in can ...").
- condition: ${
        finding.assumption?.trim()
            ? 'one statement, at most 25 words, that starts with "Only if" and says what must be true for this to be a problem, and only that ("Only if JWT_SECRET is empty in production."). The code in the report was already read: never make it about that code. It is about something outside it (the gateway, the network, the deployment, a setting, another service), so name it. Never a question.'
            : 'leave it out.'
    }
- fix: one sentence, at most 30 words, with the change to make and the file or function to make it in. Never tell them to delete, rotate or revoke something unless the fix above does.`;
}

/**
 * The model's answer as it may be stored: one line each, credentials masked,
 * nothing that is too long to be a summary. A condition only for a finding
 * that depends on something, and only when it reads as one.
 */
export function readSummary(
    raw: z.infer<typeof SUMMARY_SCHEMA> | undefined,
    finding: Pick<ScanFinding, 'assumption'>,
): FindingSummary | undefined {
    const line = (value?: string) => {
        const text = clean(maskCredentials(value ?? ''), SUMMARY_MAX + 1);
        return text.length > SUMMARY_MAX ? '' : text;
    };
    const impact = line(raw?.impact);
    const fix = line(raw?.fix);
    const said = finding.assumption?.trim() ? line(raw?.condition) : '';
    const condition =
        /^only if\b/i.test(said) && !said.endsWith('?') ? said : '';
    if (!impact && !fix && !condition) return undefined;
    return {
        ...(impact && { impact }),
        ...(condition && { condition }),
        ...(fix && { fix }),
    };
}
