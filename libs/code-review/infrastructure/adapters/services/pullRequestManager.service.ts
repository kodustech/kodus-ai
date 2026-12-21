import { createLogger } from '@libs/core/log/logger';
import { Injectable } from '@nestjs/common';
import pLimit from 'p-limit';

import { FileChange } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { Commit } from '@libs/core/infrastructure/config/types/general/commit.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import {
    ChangedFilesOptions,
    ChangedFilesSource,
    IPullRequestManagerService,
    ReviewedBase,
} from '@libs/code-review/domain/contracts/PullRequestManagerService.contract';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { CacheService } from '@libs/core/cache/cache.service';
import { isFileMatchingGlob } from '@libs/common/utils/glob-utils';
import { PullRequestAuthor } from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';
import { RebaseInterdiffResult, rebaseInterdiff } from './rebase-interdiff';
import { PATCH_TIMEOUT_MS, patchBetween } from './implementation-check-patches';
import { PullRequestChangesUnreadableError } from '@libs/code-review/domain/errors/pull-request-changes-unreadable.error';

@Injectable()
export class PullRequestHandlerService implements IPullRequestManagerService {
    private readonly logger = createLogger(PullRequestHandlerService.name);

    /**
     * Limite de concorrência para requisições de conteúdo de arquivos.
     *
     * Foi reduzido de 100 para 30 após incidente em que uma única
     * instalação saturou o bucket horário da GitHub App (5k-15k req/h)
     * e bloqueou code-review + webhook por ~1h em todos os jobs daquela
     * org. Com prefetch=20 por worker e 15 workers, 30 já permite até
     * 9000 chamadas simultâneas no cluster — qualquer valor maior só
     * acelera a saturação sem ganho proporcional de throughput.
     */
    private readonly FILE_CONTENT_CONCURRENCY = 30;

    constructor(
        private readonly codeManagementService: CodeManagementService,
        private readonly cacheService: CacheService,
    ) {}

    async getPullRequestDetails(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { name: string; id: any; fullName?: string },
        prNumber: number,
    ): Promise<any> {
        try {
            return await this.codeManagementService.getPullRequest({
                organizationAndTeamData,
                repository,
                prNumber,
            });
        } catch (error) {
            this.logger.error({
                message: 'Error fetching pull request details',
                context: PullRequestHandlerService.name,
                error,
                metadata: {
                    organizationAndTeamData,
                    repository,
                    prNumber,
                },
            });
            throw error;
        }
    }

    /** A file read for a diff here is no larger than this. */
    private readonly MAX_FILE_BYTES_FOR_PATCH = 1_000_000;

    /** All the diffs of one push together hold the thread no longer than this. */
    private readonly PATCH_BUDGET_MS = 10_000;

    async getFilePatchesBetweenCommits(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; fullName?: string };
        filenames: string[];
        fromSha: string;
        toSha: string;
    }): Promise<
        | {
              files: Pick<FileChange, 'filename' | 'patch'>[];
              removed: string[];
              /** Files that could not be read at one of the commits, or diffed in time. */
              unreadable: string[];
          }
        | undefined
    > {
        const { organizationAndTeamData, repository, fromSha, toSha } = params;
        const filenames = [...new Set(params.filenames)];
        if (!filenames.length || fromSha === toSha) {
            return { files: [], removed: [], unreadable: [] };
        }
        const read = (path: string, ref: string) =>
            this.codeManagementService.getFileContentAtRef({
                organizationAndTeamData,
                // `fullName` names the owner, which the GitHub read needs
                // when the integration's selection does not list the repo.
                repository,
                path,
                ref,
                maxBytes: this.MAX_FILE_BYTES_FOR_PATCH,
            });

        const limit = pLimit(8);
        const pairs = await Promise.all(
            filenames.map((filename) =>
                limit(async () => {
                    try {
                        const [before, after] = await Promise.all([
                            read(filename, fromSha),
                            read(filename, toSha),
                        ]);
                        return { filename, before, after };
                    } catch (error) {
                        // Too big or unreadable: this file stays as the
                        // provider's diff left it.
                        this.logger.warn({
                            message: `Could not read ${filename} at both commits for a diff`,
                            context: PullRequestHandlerService.name,
                            error,
                            metadata: {
                                organizationId:
                                    organizationAndTeamData?.organizationId,
                                repositoryId: repository?.id,
                                fromSha,
                                toSha,
                            },
                        });
                        return null;
                    }
                }),
            ),
        );
        // The platform has no read at an exact commit.
        if (
            pairs.some(
                (p) => p && (p.before === undefined || p.after === undefined),
            )
        ) {
            return undefined;
        }

        const files: Pick<FileChange, 'filename' | 'patch'>[] = [];
        const removed: string[] = [];
        const unreadable: string[] = [];
        pairs.forEach((pair, i) => {
            if (!pair) unreadable.push(filenames[i]);
        });
        const diffStart = Date.now();
        for (const pair of pairs) {
            if (!pair) continue;
            const { filename, before, after } = pair;
            if (after === null) {
                // Absent at both commits: nothing says what happened to it.
                if (before === null) unreadable.push(filename);
                else removed.push(filename);
                continue;
            }
            // The diffs run on the event loop: past the push's budget, a
            // file is left unmeasured rather than delaying the check.
            const left = this.PATCH_BUDGET_MS - (Date.now() - diffStart);
            const patch =
                left > 0
                    ? patchBetween(
                          before ?? '',
                          after,
                          Math.min(left, PATCH_TIMEOUT_MS),
                      )
                    : undefined;
            if (patch === undefined) unreadable.push(filename);
            else if (patch) files.push({ filename, patch });
            // Lets other jobs, timers and the broker heartbeat run between
            // two diffs, so the thread is held at most one file's limit.
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        return { files, removed, unreadable };
    }

    async getChangedFiles(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { name: string; id: any; fullName?: string },
        pullRequest: any,
        ignorePaths?: string[],
        lastCommit?: string,
        reviewedBase?: ReviewedBase,
        options?: ChangedFilesOptions,
    ): Promise<FileChange[]> {
        try {
            let changedFiles: FileChange[];

            if (lastCommit) {
                changedFiles = await this.getChangedFilesSinceLastCommit(
                    organizationAndTeamData,
                    repository,
                    pullRequest,
                    lastCommit,
                    reviewedBase,
                    options?.onDiffSource,
                    // Removed files leave the list below; only a caller that
                    // reads them asks for the ones the PR no longer lists.
                    !!options?.onRemovedFiles,
                    // Implementation tracking needs reverts, which the
                    // current PR diff no longer carries (#2838).
                    !!options?.includeAllCompareHunks,
                );
            } else {
                options?.onDiffSource?.('none');
                // Retrieve all files changed in the pull request. Pass
                // `headSha` and `baseSha` so the adapter binds cached files to both refs
                // — `getChangedFilesMetadata` will hit the same key in the
                // same job, halving the GitHub fan-out.
                changedFiles =
                    await this.codeManagementService.getFilesByPullRequestId({
                        organizationAndTeamData,
                        repository,
                        prNumber: pullRequest?.number,
                        headSha: pullRequest?.head?.sha,
                        ...(pullRequest?.base?.sha
                            ? { baseSha: pullRequest.base.sha }
                            : {}),
                    });
            }

            // Filter files based on ignorePaths and retrieve their content.
            // Also skip `removed` files: they don't exist in the head ref,
            // so `getRepositoryContentFile` would 404 + fall back to base
            // ref — wasting two GitHub requests for content we'll never
            // review. Real impact: ~10-20% of /contents calls on PRs with
            // file deletions.
            options?.onRemovedFiles?.(
                (changedFiles ?? [])
                    .filter((file) => file.status === 'removed')
                    .map((file) => file.filename),
            );
            const filteredFiles = changedFiles?.filter((file) => {
                if (file.status === 'removed') return false;
                return !isFileMatchingGlob(file.filename, ignorePaths);
            });

            if (!filteredFiles?.length) {
                this.logger.warn({
                    message: `No files to review after filtering PR#${pullRequest?.number}`,
                    context: PullRequestHandlerService.name,
                    metadata: {
                        repository,
                        prNumber: pullRequest?.number,
                        ignorePaths,
                        changedFilePaths:
                            changedFiles?.map((file) => file.filename) || [],
                    },
                });
            }

            // Retrieve the content of the filtered files with concurrency limit
            if (filteredFiles && filteredFiles.length > 0) {
                const limit = pLimit(this.FILE_CONTENT_CONCURRENCY);

                const filesWithContent = await Promise.all(
                    filteredFiles.map((file) =>
                        limit(async () => {
                            try {
                                const fileContent =
                                    await this.codeManagementService.getRepositoryContentFile(
                                        {
                                            organizationAndTeamData,
                                            repository,
                                            file,
                                            pullRequest,
                                        },
                                    );

                                // If the content exists and is in base64, decode it
                                const content = fileContent?.data?.content;
                                let decodedContent = content;

                                if (
                                    content &&
                                    fileContent?.data?.encoding === 'base64'
                                ) {
                                    decodedContent = Buffer.from(
                                        content,
                                        'base64',
                                    ).toString('utf-8');
                                }

                                return {
                                    ...file,
                                    fileContent: decodedContent,
                                };
                            } catch (error) {
                                this.logger.error({
                                    message: `Error fetching content for file: ${file.filename}`,
                                    context: PullRequestHandlerService.name,
                                    error,
                                    metadata: {
                                        organizationAndTeamData,
                                        repository,
                                        prNumber: pullRequest?.number,
                                        filename: file.filename,
                                    },
                                });
                                return file;
                            }
                        }),
                    ),
                );

                return filesWithContent;
            }

            return filteredFiles || [];
        } catch (error) {
            this.logger.error({
                message: 'Error fetching changed files',
                context: PullRequestHandlerService.name,
                error,
                metadata: { ...pullRequest, repository },
            });
            throw error;
        }
    }

    async getPullRequestAuthorsWithCache(
        organizationAndTeamData: OrganizationAndTeamData,
        determineBots?: boolean,
    ): Promise<PullRequestAuthor[]> {
        const baseKey = organizationAndTeamData.teamId
            ? `pr_authors_60d_${organizationAndTeamData.organizationId}_${organizationAndTeamData.teamId}`
            : `pr_authors_60d_${organizationAndTeamData.organizationId}`;
        const cacheKey = determineBots ? `${baseKey}_bots` : baseKey;
        const TTL = 10 * 60 * 1000; // 10 minutos

        try {
            const cachedAuthors =
                await this.cacheService.getFromCache<PullRequestAuthor[]>(
                    cacheKey,
                );

            if (cachedAuthors?.length > 0) {
                return cachedAuthors;
            }

            const authors =
                await this.codeManagementService.getPullRequestAuthors({
                    organizationAndTeamData,
                    determineBots,
                });

            await this.cacheService.addToCache(cacheKey, authors, TTL);

            return authors;
        } catch (error) {
            this.logger.error({
                message: 'Error fetching pull request authors',
                context: PullRequestHandlerService.name,
                error,
                metadata: { organizationAndTeamData },
            });
            throw error;
        }
    }

    async getNewCommitsSinceLastExecution(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { name: string; id: any; fullName?: string },
        pullRequest: any,
        lastCommit?: any,
    ): Promise<Commit[]> {
        try {
            const commits =
                (await this.codeManagementService.getCommitsForPullRequestForCodeReview(
                    {
                        organizationAndTeamData,
                        repository,
                        prNumber: pullRequest?.number,
                        // Memoize by (PR, SHA) — CommentManagerService hits
                        // the same call during comment threading, so this
                        // dedups the second fetch in the same pipeline.
                        headSha: pullRequest?.head?.sha,
                    },
                )) as Commit[];

            if (!commits || commits.length === 0) {
                this.logger.warn({
                    message: `No commits found for PR#${pullRequest?.number}`,
                    context: PullRequestHandlerService.name,
                    metadata: {
                        organizationAndTeamData,
                        repository,
                        pullRequestNumber: pullRequest?.number,
                    },
                });
                return [];
            }

            if (lastCommit && lastCommit.sha) {
                const lastCommitIndex = commits.findIndex(
                    (commit) => commit.sha === lastCommit.sha,
                );

                if (lastCommitIndex !== -1) {
                    return commits.slice(lastCommitIndex + 1);
                }
            }

            return commits;
        } catch (error) {
            this.logger.error({
                message: 'Error fetching new commits since last execution',
                context: PullRequestHandlerService.name,
                error,
                metadata: {
                    organizationAndTeamData,
                    repository,
                    pullRequestNumber: pullRequest?.number,
                    lastCommit,
                },
            });

            throw error;
        }
    }

    /**
     * Busca apenas metadados dos arquivos alterados (sem conteúdo).
     * Mais rápido que getChangedFiles pois não faz chamadas repos.getContent.
     */
    async getChangedFilesMetadata(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { name: string; id: any; fullName?: string },
        pullRequest: any,
        lastCommit?: string,
        reviewedBase?: ReviewedBase,
    ): Promise<FileChange[]> {
        try {
            let changedFiles: FileChange[];

            if (lastCommit) {
                changedFiles = await this.getChangedFilesSinceLastCommit(
                    organizationAndTeamData,
                    repository,
                    pullRequest,
                    lastCommit,
                    reviewedBase,
                );
            } else {
                changedFiles =
                    await this.codeManagementService.getFilesByPullRequestId({
                        organizationAndTeamData,
                        repository,
                        prNumber: pullRequest?.number,
                        // Memoization key (see GithubService.getFilesByPullRequestId).
                        // The same call lands in `getChangedFiles` earlier in
                        // the pipeline; same (PR, head, base) → cache hit, no extra
                        // GitHub round-trip on this second hop.
                        headSha: pullRequest?.head?.sha,
                        ...(pullRequest?.base?.sha
                            ? { baseSha: pullRequest.base.sha }
                            : {}),
                    });
            }

            return changedFiles || [];
        } catch (error) {
            this.logger.error({
                message: 'Error fetching changed files metadata',
                context: PullRequestHandlerService.name,
                error,
                metadata: {
                    organizationAndTeamData,
                    prNumber: pullRequest?.number,
                    repository,
                },
            });
            throw error;
        }
    }

    /**
     * `null` from the provider means the diff since the last review could not
     * be read in full (#2268), not that nothing changed: what is new is then
     * read from the PR diff at the last reviewed commit, else the whole PR.
     */
    private async getChangedFilesSinceLastCommit(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: {
            name: string;
            id: any;
            fullName?: string;
            project?: { id: any };
        },
        pullRequest: any,
        lastCommit: string | Commit,
        reviewedBase?: ReviewedBase,
        onDiffSource?: (source: ChangedFilesSource) => void,
        keepRemovedFiles = false,
        includeAllCompareHunks = false,
    ): Promise<FileChange[]> {
        const lastCommitSha =
            typeof lastCommit === 'string' ? lastCommit : lastCommit?.sha;
        // Providers read `lastCommit.sha`.
        const changedFiles =
            await this.codeManagementService.getChangedFilesSinceLastCommit({
                organizationAndTeamData,
                repository,
                prNumber: pullRequest?.number,
                lastCommit:
                    typeof lastCommit === 'string'
                        ? { sha: lastCommit }
                        : lastCommit,
                ...(keepRemovedFiles ? { keepRemovedFiles } : {}),
                ...(includeAllCompareHunks ? { includeAllCompareHunks } : {}),
            });
        if (changedFiles) {
            onDiffSource?.('incremental');
            return changedFiles;
        }

        // Without the base commit, the earlier diff would be read against the
        // new base branch, as in ValidateNewCommitsStage.
        const retargeted =
            !reviewedBase?.sha &&
            !!reviewedBase?.branch &&
            reviewedBase.branch !== pullRequest?.base?.ref;
        const interdiff =
            lastCommitSha && !retargeted
                ? await this.getRebaseInterdiff(
                      organizationAndTeamData,
                      repository,
                      pullRequest,
                      lastCommitSha,
                      reviewedBase?.sha,
                  )
                : null;

        // A file that lost a reviewed change comes back whole from the
        // interdiff (#2319, #2872); the others keep only what is new.
        const files = interdiff
            ? interdiff.files
            : await this.codeManagementService.getFilesByPullRequestId({
                  organizationAndTeamData,
                  repository,
                  prNumber: pullRequest?.number,
                  headSha: pullRequest?.head?.sha,
                  ...(pullRequest?.base?.sha
                      ? { baseSha: pullRequest.base.sha }
                      : {}),
              });
        // Not `[]`: that would skip the review as a PR with nothing new.
        // Readers answer an unreadable whole-PR list with `[]` too.
        if (!files || (!interdiff && !files.length)) {
            throw new PullRequestChangesUnreadableError(
                pullRequest?.number,
                lastCommitSha,
            );
        }

        // A file read whole does not say what changed since the review, so
        // the implementation check must not read the list as an interdiff.
        const revertedFiles = interdiff?.revertedFiles ?? [];
        onDiffSource?.(
            interdiff && !revertedFiles.length ? 'interdiff' : 'full',
        );

        this.logger.warn({
            message: `Diff of PR#${pullRequest?.number} since the last review was unreadable; reviewing ${interdiff ? 'its changes since then' : 'the whole PR'}`,
            context: PullRequestHandlerService.name,
            metadata: {
                organizationId: organizationAndTeamData?.organizationId,
                teamId: organizationAndTeamData?.teamId,
                repositoryId: repository?.id,
                prNumber: pullRequest?.number,
                lastCommitSha,
                headSha: pullRequest?.head?.sha,
                ...(pullRequest?.base?.sha
                    ? { baseSha: pullRequest.base.sha }
                    : {}),
                fallback: interdiff ? 'interdiff' : 'full',
                previousDiffBase: interdiff?.previousDiffBase,
                retargeted,
                revertedFiles: revertedFiles.length,
                revertedFileNames: revertedFiles.slice(0, 20),
                files: files.length,
                reason: 'incremental_diff_unavailable',
            },
        });

        return files;
    }

    /**
     * The PR diff Kody reviewed (at its head and base) beside the PR diff now,
     * each read whole from the host. Null when either read fails or the
     * current one is empty. Every file of either diff is compared, with or
     * without a patch: a file that has no patch on one side (binary, collapsed)
     * lands in `files`, one the current diff lacks in `revertedFiles` or
     * `droppedFiles`, so the approval restore (#3101) holds only when both
     * diffs carry the same changes, hunk for hunk.
     */
    async getRebaseInterdiff(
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
              currentFiles: FileChange[];
              previousDiffBase: 'reviewed_sha' | 'base_branch';
          })
        | null
    > {
        // The base commit the review read the PR against, when stored: the
        // base branch's tip moves when that branch is rewritten (a stacked
        // PR's lower branch) and then reads its commits into the old diff.
        const previous =
            await this.codeManagementService.getPullRequestFilesAtCommit({
                organizationAndTeamData,
                repository,
                prNumber: pullRequest?.number,
                baseBranch: pullRequest?.base?.ref,
                ...(reviewedBaseSha ? { baseSha: reviewedBaseSha } : {}),
                headSha: previousHeadSha,
            });
        if (!previous) return null;

        const current = await this.getChangedFilesMetadata(
            organizationAndTeamData,
            repository,
            pullRequest,
        );
        // An empty current diff is a failed read, not a PR with nothing in it.
        if (!current.length) return null;

        return {
            ...rebaseInterdiff(current, previous),
            currentFiles: current,
            previousDiffBase: reviewedBaseSha ? 'reviewed_sha' : 'base_branch',
        };
    }

    /**
     * Enriquece arquivos com conteúdo.
     * Usado para buscar conteúdo apenas dos arquivos que passaram pelo filtro ignorePaths.
     *
     * GitHub: 1 GraphQL request por batch de 50 arquivos (custa 1 ponto no
     * bucket graphql), vs N REST `repos.getContent` (1 ponto cada no
     * bucket core). Cai pra REST per-file quando a plataforma não suporta
     * batch ou quando o batch falha. Demais plataformas: REST per-file
     * com pLimit (comportamento original preservado).
     */
    async enrichFilesWithContent(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { name: string; id: any; fullName?: string },
        pullRequest: any,
        files: FileChange[],
    ): Promise<FileChange[]> {
        if (!files || files.length === 0) {
            return [];
        }

        const decode = (fc: any) => {
            const content = fc?.data?.content;
            if (
                typeof content === 'string' &&
                fc?.data?.encoding === 'base64'
            ) {
                return Buffer.from(content, 'base64').toString('utf-8');
            }
            return content;
        };

        try {
            // Batch path. The platform adapter returns null when it
            // doesn't support batch (GitLab/Bitbucket/Azure/Forgejo
            // today) — falls through to the per-file path below.
            // Wrapped in its own try/catch so a throw from the batch
            // method (e.g., GraphQL client setup failure, expired
            // installation token) degrades gracefully to per-file REST
            // instead of aborting the whole stage.
            let batchMap: Map<string, any> | null | undefined;
            try {
                batchMap =
                    await this.codeManagementService.getRepositoryContentBatch({
                        organizationAndTeamData,
                        repository,
                        files,
                        pullRequest,
                    });
            } catch (batchErr) {
                this.logger.warn({
                    message:
                        'getRepositoryContentBatch threw — falling back to REST per-file',
                    context: PullRequestHandlerService.name,
                    error: batchErr,
                    metadata: {
                        organizationAndTeamData,
                        prNumber: pullRequest?.number,
                        repositoryName: repository?.name,
                        fileCount: files.length,
                    },
                });
                batchMap = null;
            }

            if (batchMap) {
                return files.map((file) => {
                    const fc = batchMap.get(file.filename);
                    if (!fc) {
                        this.logger.warn({
                            message: `Batch returned no content for file: ${file.filename}`,
                            context: PullRequestHandlerService.name,
                            metadata: {
                                organizationAndTeamData,
                                prNumber: pullRequest?.number,
                                filename: file.filename,
                            },
                        });
                        return file;
                    }
                    return { ...file, fileContent: decode(fc) };
                });
            }

            // REST per-file fallback (GitLab/Bitbucket/Azure or batch
            // returned null). pLimit caps concurrency to keep secondary
            // rate-limit and connection pressure in check.
            const limit = pLimit(this.FILE_CONTENT_CONCURRENCY);
            const filesWithContent = await Promise.all(
                files.map((file) =>
                    limit(async () => {
                        try {
                            const fileContent =
                                await this.codeManagementService.getRepositoryContentFile(
                                    {
                                        organizationAndTeamData,
                                        repository,
                                        file,
                                        pullRequest,
                                    },
                                );

                            return {
                                ...file,
                                fileContent: decode(fileContent),
                            };
                        } catch (error) {
                            this.logger.error({
                                message: `Error fetching content for file: ${file.filename}`,
                                context: PullRequestHandlerService.name,
                                error,
                                metadata: {
                                    organizationAndTeamData,
                                    prNumber: pullRequest?.number,
                                    repository,
                                    filename: file.filename,
                                },
                            });
                            return file;
                        }
                    }),
                ),
            );

            return filesWithContent;
        } catch (error) {
            this.logger.error({
                message: 'Error enriching files with content',
                context: PullRequestHandlerService.name,
                error,
                metadata: {
                    organizationAndTeamData,
                    prNumber: pullRequest?.number,
                    repository,
                    fileCount: files.length,
                },
            });
            throw error;
        }
    }
}
