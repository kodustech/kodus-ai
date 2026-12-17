import { classifyGitHubError } from '@libs/core/workflow/domain/errors/classify-github-error';
import { RateLimitError } from '@libs/core/workflow/domain/errors/rate-limit.error';

/** GitHub answered with a rate limit (its classifier, the message, or the rate-limit headers): worth a retry, never a refusal. */
export function isGitHubRateLimited(error: unknown): boolean {
    const message = String((error as { message?: unknown })?.message ?? '');
    const headers = (error as { response?: { headers?: Record<string, unknown> } })?.response?.headers ?? {};
    return (
        classifyGitHubError(error) instanceof RateLimitError ||
        /rate limit/i.test(message) ||
        String(headers['x-ratelimit-remaining']) === '0' ||
        headers['retry-after'] !== undefined
    );
}

/**
 * GitHub refused a comment for the token's access to the repository ("Resource not accessible by personal access token" or
 * "by integration"): customer-side, lasting until the token changes. Never a rate limit, a locked conversation or a 5xx.
 */
export function isCommentPermissionRefusal(error: unknown): boolean {
    const status = (error as { status?: number })?.status;
    const message = String((error as { message?: unknown })?.message ?? '');
    return !isGitHubRateLimited(error) && (status === 403 || status === 404) && /resource not accessible/i.test(message);
}
