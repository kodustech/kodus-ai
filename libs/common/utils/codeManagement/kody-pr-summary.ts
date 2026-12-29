export const KODY_PR_SUMMARY_START = '<!-- kody-pr-summary:start -->';
export const KODY_PR_SUMMARY_END = '<!-- kody-pr-summary:end -->';

/**
 * The description without the PR summary Kody writes into it
 * (`commentManager.service.ts`): generated text, so what it says is not what
 * the author wrote. One pass over the text; a start with no end is left as
 * it is.
 */
export function withoutKodySummary(body: string): string {
    let out = '';
    let at = 0;
    for (;;) {
        const start = body.indexOf(KODY_PR_SUMMARY_START, at);
        if (start < 0) {
            return out + body.slice(at);
        }
        const end = body.indexOf(
            KODY_PR_SUMMARY_END,
            start + KODY_PR_SUMMARY_START.length,
        );
        if (end < 0) {
            return out + body.slice(at);
        }
        out += body.slice(at, start);
        at = end + KODY_PR_SUMMARY_END.length;
    }
}
