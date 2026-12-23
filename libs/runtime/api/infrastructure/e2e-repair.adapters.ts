import type { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { withConnectionOf } from '@libs/runtime-publish/application/connection-of';
import { hasCommentMarker, withCommentMarker } from '@libs/runtime-publish/domain/render-runtime-comment';
import type { RepositoryResolver } from '@libs/runtime-publish/domain/runtime-publish.ports';
import type { ISandboxProvider } from '@libs/sandbox/domain/contracts/sandbox.provider';

import type { RepairPullRequestComments, RepairWorkspace, RepairWorkspaces } from '../domain/e2e-repair';

/**
 * The repository of a repair, cloned in the same sandbox a review reads. Only its search and its listing are handed on: no
 * command the model or the repository chose ever runs, whichever provider the deployment uses.
 */
export class SandboxRepairWorkspaces implements RepairWorkspaces {
    constructor(
        private readonly sandboxes: ISandboxProvider,
        private readonly codeManagement: Pick<CodeManagementService, 'getCloneParams' | 'connectionIdFor'>,
        private readonly repositories: RepositoryResolver,
    ) {}

    async open(input: Parameters<RepairWorkspaces['open']>[0]): Promise<RepairWorkspace | null> {
        if (!this.sandboxes.isAvailable()) return null;
        const team = { organizationId: input.organizationId, teamId: input.teamId };
        const repository = await this.repositories.resolve(team, input.repositoryId);
        if (!repository) return null;
        const clone = await this.codeManagement.getCloneParams({
            organizationAndTeamData: await withConnectionOf(this.codeManagement, team, repository),
            repository: { id: repository.id, name: repository.name, fullName: repository.fullName, defaultBranch: input.branch },
        });
        if (!clone?.url) return null;
        const sandbox = await this.sandboxes.createSandboxWithRepo({
            cloneUrl: clone.url,
            authToken: clone.auth?.token ?? '',
            ...(clone.auth?.username ? { authUsername: clone.auth.username } : {}),
            platform: clone.provider,
            branch: input.branch,
            checkoutSha: input.sha,
            ...team,
            sandboxMetadata: { purpose: 'runtime-e2e-repair' },
        });
        if (sandbox.type === 'null') {
            await sandbox.cleanup();
            return null;
        }
        return {
            grep: (pattern, path, glob) => sandbox.remoteCommands.grep(pattern, path, glob),
            listDir: (path, maxDepth) => sandbox.remoteCommands.listDir(path, maxDepth),
            close: () => sandbox.cleanup(),
        };
    }
}

export class CodeManagementRepairComments implements RepairPullRequestComments {
    constructor(
        private readonly codeManagement: Pick<CodeManagementService, 'createIssueComment' | 'getAllCommentsInPullRequest' | 'connectionIdFor'>,
        private readonly repositories: RepositoryResolver,
    ) {}

    async post(input: Parameters<RepairPullRequestComments['post']>[0]): Promise<boolean> {
        const team = { organizationId: input.organizationId, teamId: input.teamId };
        const repository = await this.repositories.resolve(team, input.repositoryId);
        if (!repository) return false;
        const target = { organizationAndTeamData: await withConnectionOf(this.codeManagement, team, repository), repository: { id: repository.id, name: repository.name }, prNumber: input.prNumber };
        if (input.mayBePosted) {
            const comments: Array<{ body?: unknown }> | null | undefined = await this.codeManagement.getAllCommentsInPullRequest({ ...target, failOnError: true });
            // No answer is not an empty list: the claim is kept and a later call looks again.
            if (!comments) throw new Error('the comments of the pull request could not be read');
            if (comments.some((c) => hasCommentMarker(c?.body, input.marker))) return true;
        }
        const comment = await this.codeManagement.createIssueComment({ ...target, body: withCommentMarker(input.body, input.marker) });
        return !!comment;
    }
}
