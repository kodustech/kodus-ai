import type {
    TaskLinks,
    TaskReference,
    TrackerLookup,
} from '../business-validation.types';
import { isSameRepository } from '../task-references';
import { asRecord } from '../value-utils';
import { artifactContext } from './github-issue-artifacts';
import { McpToolSession } from './mcp-tool-session';
import { McpTaskTracker, TrackerReadContext } from './tracker';

export const GIT_ISSUES_TOOLS = ['KODUS_GET_ISSUE'];

/**
 * Kodus's Git Issues MCP: issues of the repository's own host (GitHub,
 * GitLab, Bitbucket, Forgejo). The host answers `null` for a number that is a
 * pull request, so `Closes #70` on a PR number is not found, never a task.
 */
export class GitIssuesTracker extends McpTaskTracker {
    readonly name = 'Git Issues';

    /** `chosen`: the team picked Git Issues as its one task source. */
    constructor(
        session: McpToolSession,
        private readonly chosen = false,
    ) {
        super(session);
    }

    /**
     * `#12`, and a number a team's own id pattern captured (`TCK-(\d+)` on
     * `TCK-12`) when Git Issues is the source the team chose: the pattern
     * names no tracker, and read under `auto` `T1234` would judge the PR
     * against issue #1234 of the repository.
     */
    canRead(reference: TaskReference): boolean {
        return (
            reference.kind === 'git_issue' ||
            (this.chosen &&
                reference.kind === 'key' &&
                /^\d+$/.test(reference.id))
        );
    }

    protected async lookup(
        reference: TaskReference,
        context: TrackerReadContext,
        options?: { asParent?: boolean },
    ): Promise<TrackerLookup> {
        // A parent is read by its bare number here, whatever the source.
        if (
            reference.kind !== 'git_issue' &&
            !(reference.kind === 'key' && /^\d+$/.test(reference.id))
        ) {
            return { status: 'not_found' };
        }
        // An issue of another repository is read only from a repository
        // the workspace selected, named as it is stored; any other is a
        // reference nothing answers.
        const named =
            reference.kind === 'git_issue' ? reference.repository : undefined;
        const elsewhere =
            !!named && !isSameRepository(named, context.repository);
        const repository = elsewhere
            ? context.referableRepositories?.find((candidate) =>
                  isSameRepository(named, candidate),
              )
            : context.repository;
        if (
            (elsewhere && !repository) ||
            (!elsewhere && context.repositoryOutsideSelection)
        ) {
            return { status: 'not_found' };
        }
        if (!repository?.owner || !repository.name) {
            return {
                status: 'error',
                message: 'The repository owner is unknown',
            };
        }

        const payload = asRecord(
            await this.session.call('KODUS_GET_ISSUE', {
                organizationId: context.organizationAndTeamData.organizationId,
                teamId: context.organizationAndTeamData.teamId,
                repository: { owner: repository.owner, name: repository.name },
                issueNumber: Number(reference.id),
                // Artifacts are the spec of the linked issue, not of its parent.
                ...(options?.asParent ? {} : { includeArtifacts: true }),
            }),
        );
        if (payload.success === false) {
            const cause = [payload.message, payload.error].find(
                (v): v is string => typeof v === 'string' && !!v.trim(),
            );
            return {
                status: 'error',
                message: cause
                    ? `Git Issues failed: ${cause}`
                    : 'Git Issues failed',
            };
        }
        const issue = asRecord(payload.data);
        if (
            !Object.keys(issue).length ||
            Number(issue.number) !== Number(reference.id)
        ) {
            return { status: 'not_found' };
        }

        const artifacts = artifactContext(issue);
        const body = typeof issue.body === 'string' ? issue.body : undefined;
        const links = hierarchy(issue, repository);
        return {
            status: 'found',
            task: {
                tracker: this.name,
                // One id per issue, however the PR names it: a re-check reads
                // the task back by its URL, and `acme/web#12` there next to
                // `#12` in the run before was another task to the run's
                // comparison and to what a reviewer accepted (#1941).
                id: isSameRepository(repository, context.repository)
                    ? `#${reference.id}`
                    : `${repository.owner}/${repository.name}#${reference.id}`,
                title:
                    typeof issue.title === 'string' ? issue.title : undefined,
                description: body,
                url: typeof issue.url === 'string' ? issue.url : undefined,
                ...(artifacts?.sourceTexts.length
                    ? { sourceTexts: artifacts.sourceTexts }
                    : {}),
                ...(artifacts?.hasArtifacts ? { hasArtifacts: true } : {}),
                ...(artifacts?.unreadDocuments
                    ? { unreadDocuments: artifacts.unreadDocuments }
                    : {}),
                links: artifacts?.documents.length
                    ? { ...links, documents: artifacts.documents }
                    : links,
            },
        };
    }
}

/**
 * The parent and sub-issues the host links (GitHub). A parent in another
 * repository is named, not read: reading it needs that repository's access.
 */
function hierarchy(
    issue: Record<string, unknown>,
    repository: { owner?: string; name: string },
): TaskLinks | undefined {
    const parent = asRecord(issue.parent);
    const sameRepository =
        typeof parent.repository === 'string' &&
        parent.repository.toLowerCase() ===
            `${repository.owner}/${repository.name}`.toLowerCase();
    const subtasks = (Array.isArray(issue.subIssues) ? issue.subIssues : [])
        .map((entry) => asRecord(entry))
        .filter((sub) => typeof sub.number === 'number')
        .map((sub) => ({
            id: `#${sub.number}`,
            title: typeof sub.title === 'string' ? sub.title : undefined,
            status: typeof sub.state === 'string' ? sub.state : undefined,
        }));
    const links: TaskLinks = {
        ...(typeof parent.number === 'number'
            ? sameRepository
                ? { parentId: String(parent.number) }
                : {
                      parentId: `${parent.repository}#${parent.number}`,
                  }
            : {}),
        ...(subtasks.length ? { subtasks } : {}),
    };
    return Object.keys(links).length ? links : undefined;
}
