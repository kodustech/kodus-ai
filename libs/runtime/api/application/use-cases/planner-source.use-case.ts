import {
    BadGatewayException,
    BadRequestException,
    ConflictException,
    ForbiddenException,
    Inject,
    Injectable,
} from '@nestjs/common';
import {
    PlannerSourceRequestSchema,
    PLANNER_SOURCE_LIMITS,
    parsePlannerSourceResponse,
} from '@libs/runtime/contracts/planner-source';
import {
    modelView,
    RepoPathError,
    repoPath,
    type RepoReader,
} from '@libs/runtime/planner/repo-reader';
import {
    RUNTIME_API_CONFIG,
    RUNTIME_CLOCK,
    RUNTIME_GIT_PORT,
    RUNTIME_RUN_PROJECTION_STORE,
    type RuntimeApiConfig,
    type Clock,
    type RuntimeGitPort,
    type RunProjectionReader,
} from '../../domain/ports';
import { GitRepoReader } from '../recipe-author/git-repo-reader';
import {
    runtimeWorkerScope,
    verifyRuntimeWorkerToken,
} from '../runtime-worker-scope';

/** Small bounded cache: only immutable SHA readers and changed-path metadata, never credentials. */
@Injectable()
export class RuntimePlannerSourceUseCase {
    private readonly contexts = new Map<
        string,
        {
            base: RepoReader;
            head: RepoReader;
            changedPaths: string[];
            expires: number;
        }
    >();
    constructor(
        @Inject(RUNTIME_API_CONFIG) private readonly config: RuntimeApiConfig,
        @Inject(RUNTIME_CLOCK) private readonly now: Clock,
        @Inject(RUNTIME_RUN_PROJECTION_STORE)
        private readonly runs: RunProjectionReader,
        @Inject(RUNTIME_GIT_PORT) private readonly git: RuntimeGitPort,
    ) {}

    async execute(input: { authorization?: string; body: unknown }) {
        verifyRuntimeWorkerToken(this.config, this.now, input.authorization);
        const parsed = PlannerSourceRequestSchema.safeParse(input.body);
        if (!parsed.success)
            throw new BadRequestException('Invalid planner source request');
        const req = parsed.data;
        const { claims, run } = await runtimeWorkerScope(
            { config: this.config, now: this.now, runs: this.runs },
            input.authorization,
            req.scope,
        );
        let path = '';
        if ('path' in req) {
            try {
                path = repoPath(req.path, { dir: req.op === 'list' });
            } catch {
                throw new BadRequestException('Invalid repository path');
            }
        }
        const key = `${claims.organizationId}:${run.runId}:${run.attempt}:${run.baseSha}:${run.headSha}`;
        let context = this.contexts.get(key);
        if (!context || context.expires <= this.now().getTime()) {
            const target = {
                organizationId: claims.organizationId,
                teamId: claims.teamId,
                repositoryId: run.repositoryId,
                repositoryName: run.repositoryName,
            };
            const pr = { ...target, prNumber: run.prNumber };
            const readGit = async <T>(read: () => Promise<T>): Promise<T> => {
                try {
                    return await read();
                } catch {
                    throw new BadGatewayException(
                        'Repository source unavailable',
                    );
                }
            };
            const before = await readGit(() => this.git.getPullRequestHead(pr));
            if (!before || before.headSha !== run.headSha)
                throw new ConflictException('The pull request head changed');
            const diff = await readGit(() =>
                this.git.getPullRequestDiff({ ...pr, headSha: run.headSha }),
            );
            const after = await readGit(() => this.git.getPullRequestHead(pr));
            if (!after || after.headSha !== run.headSha)
                throw new ConflictException('The pull request head changed');
            if (diff.files.length > 501)
                throw new BadGatewayException('Repository diff is too large');
            let changedPaths: string[];
            try {
                changedPaths = [
                    ...new Set(diff.files.map((f) => repoPath(f.path))),
                ];
            } catch {
                throw new BadGatewayException('Repository diff is invalid');
            }
            const boundedGit = {
                readFileAtCommit: this.git.readFileAtCommit.bind(this.git),
                ...(this.git.readFilesAtCommit
                    ? {
                          readFilesAtCommit: this.git.readFilesAtCommit.bind(
                              this.git,
                          ),
                      }
                    : {}),
                ...(this.git.listFileCommits
                    ? {
                          listFileCommits: this.git.listFileCommits.bind(
                              this.git,
                          ),
                      }
                    : {}),
                ...(this.git.listFilesAtCommit
                    ? {
                          listFilesAtCommit: async (
                              input: Parameters<
                                  NonNullable<
                                      RuntimeGitPort['listFilesAtCommit']
                                  >
                              >[0],
                          ) => {
                              const paths =
                                  await this.git.listFilesAtCommit!(input);
                              if (
                                  paths !== 'unsupported_platform' &&
                                  (paths.length > PLANNER_SOURCE_LIMITS.treePaths ||
                                      Buffer.byteLength(
                                          JSON.stringify(paths),
                                          'utf8',
                                      ) > 10_000_000)
                              )
                                  throw new BadGatewayException(
                                      'Repository tree is too large',
                                  );
                              return paths;
                          },
                      }
                    : {}),
            };
            context = {
                base: new GitRepoReader(boundedGit, {
                    ...target,
                    sha: run.baseSha,
                }),
                head: new GitRepoReader(boundedGit, {
                    ...target,
                    sha: run.headSha,
                }),
                changedPaths,
                expires: this.now().getTime() + 60_000,
            };
            // Each reader caches one tree. Bound tree ingestion separately in the adapter.
            if (this.contexts.size >= PLANNER_SOURCE_LIMITS.cacheEntries)
                this.contexts.delete(this.contexts.keys().next().value!);
            this.contexts.set(key, context);
        }
        if (req.op === 'context')
            return parsePlannerSourceResponse({
                repositoryName: run.repositoryName,
                baseSha: run.baseSha,
                headSha: run.headSha,
                changedPaths: context.changedPaths,
            });
        if (req.op === 'tree') return this.tree(context.base, req.offset);
        if (req.op === 'files')
            return this.files(context.base, req.paths, req.maxBytes);
        if (req.op === 'history') {
            // Only what the PR changed: its history is what the planner asks for, and nothing else needs it.
            if (!context.changedPaths.includes(path))
                throw new ForbiddenException(
                    'Only the history of changed files may be read',
                );
            try {
                return parsePlannerSourceResponse({
                    commits: await context.base.history!(path, req.limit),
                });
            } catch {
                throw new BadGatewayException('Repository source unavailable');
            }
        }
        if (
            req.side === 'head' &&
            (req.op === 'list' || !context.changedPaths.includes(path))
        )
            throw new ForbiddenException(
                'Only changed files may be read at the head',
            );
        const reader = req.side === 'base' ? context.base : context.head;
        try {
            if (req.op === 'list') {
                const entries = await reader.list(path);
                if (entries.length > PLANNER_SOURCE_LIMITS.listEntries)
                    throw new BadGatewayException(
                        'Repository listing is too large',
                    );
                return parsePlannerSourceResponse({ entries });
            }
            if (req.op === 'exists')
                return { exists: await reader.exists!(path) };
            const text = await reader.read(path, req.maxBytes);
            return parsePlannerSourceResponse({
                text:
                    text === null ? null : modelView(path, text, req.maxBytes),
            });
        } catch (e) {
            if (e instanceof BadGatewayException) throw e;
            throw new BadGatewayException('Repository source unavailable');
        }
    }

    /** One page of the base tree, cut by count and by bytes. */
    private async tree(base: RepoReader, offset: number) {
        let all: string[];
        try {
            all = await base.paths!();
        } catch (e) {
            if (e instanceof RepoPathError)
                return parsePlannerSourceResponse({ paths: null });
            if (e instanceof BadGatewayException) throw e;
            throw new BadGatewayException('Repository source unavailable');
        }
        const paths: string[] = [];
        let bytes = 0;
        let at = offset;
        for (
            ;
            at < all.length && paths.length < PLANNER_SOURCE_LIMITS.treePage;
            at++
        ) {
            // A path past the contract's length cannot be read through it either.
            if (all[at].length > 1024) continue;
            bytes += Buffer.byteLength(JSON.stringify(all[at]), 'utf8') + 1;
            if (bytes > PLANNER_SOURCE_LIMITS.batchBytes) break;
            paths.push(all[at]);
        }
        return parsePlannerSourceResponse({
            paths,
            ...(at < all.length ? { next: at } : {}),
        });
    }

    /** Several base files, each seen as a single read shows it (secrets hidden), up to what one answer carries. */
    private async files(base: RepoReader, paths: string[], maxBytes: number) {
        let texts: Map<string, string | null>;
        const before = base.singleReads?.() ?? 0;
        try {
            texts = await base.readMany!([...new Set(paths)], maxBytes);
        } catch {
            throw new BadGatewayException('Repository source unavailable');
        }
        const files: Array<{ path: string; text: string | null }> = [];
        let bytes = 0;
        for (const [path, text] of texts) {
            const file = {
                path,
                text:
                    text === null
                        ? null
                        : modelView(repoPath(path), text, maxBytes),
            };
            const size = () =>
                Buffer.byteLength(JSON.stringify(file), 'utf8') + 1;
            if (
                files.length &&
                bytes + size() > PLANNER_SOURCE_LIMITS.batchBytes
            )
                break;
            // The first always goes, so the caller always advances: one that alone is past the answer's bound is cut.
            while (file.text && size() > PLANNER_SOURCE_LIMITS.batchBytes)
                file.text = `${file.text.slice(0, Math.floor(file.text.length * 0.8))}\n[cut]`;
            bytes += size();
            files.push(file);
        }
        // Requests of one Run may overlap and count each other's: never more than this one asked for.
        const singleReads = Math.min(paths.length, (base.singleReads?.() ?? 0) - before);
        return parsePlannerSourceResponse({ files, ...(singleReads > 0 ? { singleReads } : {}) });
    }
}
