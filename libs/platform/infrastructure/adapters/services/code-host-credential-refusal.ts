import {
    causeChain,
    hostAnswer,
    isRateLimited,
} from './integration-link-error';

export type CodeHostCredentialRefusal = { status: 401 | 403 };

/**
 * The git host refused the stored credential: a 401, or a 403 that is not a
 * rate limit (GitHub answers a spent limit with 403). A 404 is not one:
 * GitHub also answers it for a pull request that does not exist.
 */
export function codeHostCredentialRefusal(
    err: unknown,
): CodeHostCredentialRefusal | undefined {
    const answer = hostAnswer(causeChain(err));
    if (!answer) {
        return undefined;
    }
    if (answer.status === 401) {
        return { status: 401 };
    }
    if (answer.status === 403 && !isRateLimited(403, answer.link)) {
        return { status: 403 };
    }
    return undefined;
}
