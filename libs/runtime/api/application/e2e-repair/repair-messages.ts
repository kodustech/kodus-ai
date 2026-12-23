// What a repair says on the customer's pull request. Text a model wrote is cleaned: no secret, no mention, no markup of its own.
import { truncateKeepingSurrogatePairs } from '@libs/common/utils/truncate-text';
import { redactPatterns } from '@libs/runtime/redaction';

import type { E2eRepairCandidate, E2eRepairProof, E2eRepairTest } from '../../domain/e2e-repair';
import type { E2eRepairDraft } from './e2e-repair.agent';

const said = (text: string, max: number) => {
    const line = redactPatterns(text).text.replace(/\s+/g, ' ').replace(/[<>]/g, '').replace(/@/g, '@\u200b').trim();
    return line.length > max ? `${truncateKeepingSurrogatePairs(line, max - 1)}…` : line;
};
const code = (text: string, max: number) => `\`${said(text, max).replace(/`/g, "'")}\``;
const listed = (tests: readonly E2eRepairTest[]) => {
    const shown = tests.slice(0, 3).map((t) => `- ${code(t.spec, 160)}: ${said(t.title, 160)}`);
    return [...shown, ...(tests.length > 3 ? [`- and ${tests.length - 3} more with the same error`] : [])].join('\n');
};

const CAUSE = { product_bug: 'a bug in the product', outdated_test: 'an outdated test', test_environment: 'the test environment' } as const;

export function repairTitle(draft: E2eRepairDraft): string {
    return `fix(e2e): ${said(draft.summary, 90) || 'repair a test that fails on main'}`;
}

export function repairBody(candidate: E2eRepairCandidate, draft: E2eRepairDraft): string {
    return [
        `Fails on main at ${code(candidate.mainSha.slice(0, 12), 12)}:`,
        listed(candidate.tests),
        '',
        `**Cause: ${CAUSE[draft.cause]}.** ${said(draft.rootCause, 500)}`,
        ...draft.evidence.slice(0, 3).map((e) => `- ${code(e.path, 160)}: ${code(e.quote, 160)}`),
        '',
        `**Fix:** ${said(draft.fix, 500)}`,
        ...(draft.cause === 'outdated_test' ? ['', '**Please confirm:** this changes what the test expects. Merge it only if the product was meant to change.'] : []),
        '',
        '**Not proven yet.** The suite runs on this pull request, and Kody comments here whether these tests passed. A green check alone does not say it, because a failure main already has never blocks a pull request.',
    ].join('\n');
}

export function proofComment(proof: E2eRepairProof, tests: readonly E2eRepairTest[], headSha: string): string {
    const at = code(headSha.slice(0, 12), 12);
    if (proof === 'passed') return `**Proven:** the repaired tests passed at ${at}, at the first try.\n${listed(tests)}`;
    if (proof === 'failed') return `**Not fixed:** the tests still fail at ${at}. Do not merge this as a repair.\n${listed(tests)}`;
    return `**Not proven:** the suite finished at ${at}, but these tests did not run to a clean pass. Do not read the green check as a repair.\n${listed(tests)}`;
}
