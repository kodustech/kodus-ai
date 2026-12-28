import { FileChange } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { Commit } from '@libs/core/infrastructure/config/types/general/commit.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import type { RebaseInterdiffResult } from '@libs/code-review/infrastructure/adapters/services/rebase-interdiff';
import { PullRequestAuthor } from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';

export const PULL_REQUEST_MANAGER_SERVICE_TOKEN = Symbol(
    'PullRequestManagerService',
);

/**
 * Which diff `getChangedFiles` returned: the changes since the reviewed commit
 * (`incremental`), the PR's changes since then rebuilt after a rebase
 * (`interdiff`), the whole PR because neither could be read (`full`), or the
 * whole PR because there was no reviewed commit to start from (`none`), or
 * files read at the reviewed commit and at the head and diffed here
 * (`contents`), when the provider's diff could not say what changed.
 */
export type ChangedFilesSource =
    | 'incremental'
    | 'interdiff'
    | 'full'
    | 'none'
    | 'contents';

/**
 * What the last review read the PR against: its base branch, and the base
 * commit when it was stored (#2872). The commit reads the earlier PR diff as
 * it was reviewed even after the base branch was rewritten or retargeted.
 */
export type ReviewedBase = { branch?: string; sha?: string };

export type ChangedFilesOptions = {
    onDiffSource?: (source: ChangedFilesSource) => void;
    /** The files the diff deleted; they are left out of the files returned. */
    onRemovedFiles?: (filenames: string[]) => void;
    /**
     * Keep compare hunks outside the PR's current diff. The implementation
     * check reads them: a push can revert a reviewed change back to base and
     * that hunk is no longer in the PR diff (#2838).
     */
    includeAllCompareHunks?: boolean;
};

export interface IPullRequestManagerService {
    /**
     * What changed in each of `filenames` between two commits, read at both
     * and diffed here: files that changed (with their patch), files deleted
     * by `toSha`, files that could not be read at one of them; undefined
     * when the platform cannot read a file at an exact commit.
     */
    getFilePatchesBetweenCommits(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; fullName?: string };
        filenames: string[];
        fromSha: string;
        toSha: string;
    }): Promise<
        | {
              files: Pick<FileChange, 'filename' | 'patch'>[];
              removed: string[];
              unreadable: string[];
          }
        | undefined
    >;

    getPullRequestDetails(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { name: string; id: any; fullName?: string },
        prNumber: number,
    ): Promise<any>;

    getChangedFiles(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: {
            name: string;
            id: any;
            fullName?: string;
            project?: { id: any };
        },
        pullRequest: any,
        ignorePaths: string[],
        lastCommit?: string,
        reviewedBase?: ReviewedBase,
        options?: ChangedFilesOptions,
    ): Promise<FileChange[]>;

    /**
     * Busca apenas metadados dos arquivos alterados (sem conteúdo).
     * Mais rápido que getChangedFiles pois não faz chamadas repos.getContent.
     */
    getChangedFilesMetadata(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: {
            name: string;
            id: any;
            fullName?: string;
            project?: { id: any };
        },
        pullRequest: any,
        lastCommit?: string,
        /** What the last review read the PR against. A PR retargeted since
         *  then is read whole, unless the base commit was stored. */
        reviewedBase?: ReviewedBase,
    ): Promise<FileChange[]>;

    /**
     * Enriquece arquivos com conteúdo.
     * Usado para buscar conteúdo apenas dos arquivos que passaram pelo filtro ignorePaths.
     */
    enrichFilesWithContent(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: {
            name: string;
            id: any;
            fullName?: string;
            project?: { id: any };
        },
        pullRequest: any,
        files: FileChange[],
    ): Promise<FileChange[]>;

    getPullRequestAuthorsWithCache(
        organizationAndTeamData: OrganizationAndTeamData,
        determineBots?: boolean,
    ): Promise<PullRequestAuthor[]>;

    /**
     * After a rebase: the current PR files with only the hunks that were not
     * in the PR diff at `previousHeadSha`, read against `reviewedBaseSha`
     * when given, else the base branch's tip. Null when that diff can't be
     * read.
     */
    getRebaseInterdiff(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: {
            name: string;
            id: any;
            fullName?: string;
            project?: { id: any };
        },
        pullRequest: any,
        previousHeadSha: string,
        reviewedBaseSha?: string,
    ): Promise<
        | (RebaseInterdiffResult & {
              /** The current PR diff the interdiff was read from. */
              currentFiles: FileChange[];
              /** What the earlier diff was read against. */
              previousDiffBase: 'reviewed_sha' | 'base_branch';
          })
        | null
    >;

    getNewCommitsSinceLastExecution(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { name: string; id: any; fullName?: string },
        pullRequest: any,
        lastCommit?: string,
    ): Promise<Commit[]>;
}
