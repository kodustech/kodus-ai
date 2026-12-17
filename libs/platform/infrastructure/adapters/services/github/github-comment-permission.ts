import { classifyGitHubError } from '@libs/core/workflow/domain/errors/classify-github-error';
import { RateLimitError } from '@libs/core/workflow/domain/errors/rate-limit.error';

/**
 * GitHub refused a comment for the token's access to the repository ("Resource not accessible by personal access token" or
 * "by integration"): customer-side, lasting until the token changes. Never a rate limit, a locked conversation or a 5xx.
 */
export function isCommentPermissionRefusal(error: unknown): boolean {
    const status = (error as { status?: number })?.status;
    const message = String((error as { message?: unknown })?.message ?? '');
    const headers = (error as { response?: { headers?: Record<string, unknown> } })?.response?.headers ?? {};
    const rateLimited =
        classifyGitHubError(error) instanceof RateLimitError ||
        /rate limit/i.test(message) ||
        String(headers['x-ratelimit-remaining']) === '0' ||
        headers['retry-after'] !== undefined;
    return !rateLimited && (status === 403 || status === 404) && /resource not accessible/i.test(message);
}
