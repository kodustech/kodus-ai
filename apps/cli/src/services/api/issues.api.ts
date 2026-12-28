import type {
    IssueListItem,
    IssuesFixPrompt,
    IssuesFixPromptAvailability,
    RepositoryChecks,
} from '../../types/issues.js';
import { requestWithRetry } from './api-core.js';
import type { IIssuesApi } from './api.interface.js';

type RequestWithRetry = <T>(
    endpoint: string,
    options?: RequestInit,
) => Promise<T>;

/**
 * The endpoints the web app uses (apps/web/src/lib/services/issues), so a
 * user reads only the issues of repositories the web would show them.
 */
export class RealIssuesApi implements IIssuesApi {
    constructor(
        private readonly requester: RequestWithRetry = requestWithRetry,
    ) {}

    private buildAuthHeaders(accessToken: string): Record<string, string> {
        return accessToken.startsWith('kodus_')
            ? { 'X-Team-Key': accessToken }
            : { Authorization: `Bearer ${accessToken}` };
    }

    async listIssues(accessToken: string): Promise<IssueListItem[]> {
        return this.requester<IssueListItem[]>('/issues', {
            headers: this.buildAuthHeaders(accessToken),
        });
    }

    async fixPrompt(
        accessToken: string,
        ids: string[],
    ): Promise<IssuesFixPrompt> {
        return this.requester<IssuesFixPrompt>('/issues/fix-prompt', {
            method: 'POST',
            headers: this.buildAuthHeaders(accessToken),
            body: JSON.stringify({ ids }),
        });
    }

    async fixPromptAvailability(
        accessToken: string,
    ): Promise<IssuesFixPromptAvailability> {
        return this.requester<IssuesFixPromptAvailability>(
            '/issues/fix-prompt',
            { headers: this.buildAuthHeaders(accessToken) },
        );
    }

    /** The deep scan's repository checks, as the web shows them. */
    async repositoryChecks(
        accessToken: string,
        filter: { repository?: string; keys?: string[] },
    ): Promise<RepositoryChecks[]> {
        const query = new URLSearchParams();
        if (filter.repository) {
            query.set('repository', filter.repository);
        }
        if (filter.keys?.length) {
            query.set('keys', filter.keys.join(','));
        }
        // The API answers a page at a time.
        query.set('envelope', '1');
        const limit = 50;
        query.set('limit', String(limit));
        const all: RepositoryChecks[] = [];
        // A page may hold fewer than it covers: the API leaves out a repository
        // with nothing to show, so the next page starts past what was covered.
        for (let offset = 0; ; offset += limit) {
            query.set('offset', String(offset));
            const page = await this.requester<
                | RepositoryChecks[]
                | { repositories: RepositoryChecks[]; total: number }
            >('/security-scans/checks?' + query.toString(), {
                headers: this.buildAuthHeaders(accessToken),
            });
            // An API from before the pages answers the list alone.
            if (Array.isArray(page)) return page;
            all.push(...page.repositories);
            if (offset + limit >= page.total) {
                return all;
            }
        }
    }
}
