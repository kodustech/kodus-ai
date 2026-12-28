// API_RUNTIME_LLM_MAX_TOKENS_PER_ORG_DAY, read by runtime-api.config.ts.
import { createLogger } from '@libs/core/log/logger';
import { envInteger } from '@libs/runtime/contracts/env-int';

/** The org day that was in force before an empty budget meant no limit: what a malformed value gets. */
const MALFORMED_ORG_DAY_TOKENS = 5_000_000;

let malformedOrgDayLogged = false;
export const logMalformedOrgDayOnce = (message: string) => {
    if (malformedOrgDayLogged) return;
    malformedOrgDayLogged = true;
    createLogger('RuntimeApiConfig').error({ message, context: 'RuntimeApiConfig' });
};

/**
 * API_RUNTIME_LLM_MAX_TOKENS_PER_ORG_DAY, the day of an org with an empty budget. Unset, blank or 0: no day limit.
 * A value that is not a whole number >= 0 meant a limit: 5,000,000 applies and one error says so; the API still starts.
 */
export function orgDayDefaultOf(raw: string | undefined, logError: (message: string) => void): number | undefined {
    const n = envInteger(raw);
    if (n === undefined || n === 0) return undefined;
    if (n !== null && n > 0) return n;
    logError(
        `API_RUNTIME_LLM_MAX_TOKENS_PER_ORG_DAY is not a whole number >= 0 (got ${JSON.stringify(raw)}): ${MALFORMED_ORG_DAY_TOKENS} tokens per org per day apply to orgs with an empty budget. Set a whole number, or 0 or nothing for no limit.`,
    );
    return MALFORMED_ORG_DAY_TOKENS;
}
