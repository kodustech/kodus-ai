import { createLogger } from '@libs/core/log/logger';
import { Inject, Injectable } from '@nestjs/common';
import type { FileChange } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { SandboxInstance } from '@libs/sandbox/domain/contracts/sandbox.provider';
import {
    IRepositoryService,
    REPOSITORY_SERVICE_TOKEN,
} from '@libs/code-review/domain/contracts/RepositoryService.contract';
import { AstGraphRepository } from '../../repositories/astGraph.repository';
import { KodusGraphCli, KODUS_GRAPH_TIMEOUTS } from './kodus-graph-cli';
import { shSingleQuote } from '../shell-quote';

const GRAPH_DIR = '.kodus-graph';
const GRAPH_PATH = `${GRAPH_DIR}/graph.json`;
const CONTEXT_OUTPUT_PATH = `${GRAPH_DIR}/context.xml`;
const BASE_GRAPH_PATH = `${GRAPH_DIR}/base-graph.json`;

/**
 * Generates per-PR graph context for code review. Reads the indexed baseline
 * from the DB (or falls back to reconstructing it from git history), parses
 * the PR's changed files in the sandbox, and produces a prompt string that
 * enriches the review agent with call-graph awareness.
 *
 * Does not mutate the persisted baseline — that is {@link GraphIndexerService}'s job.
 */
@Injectable()
export class GraphContextService {
    private readonly logger = createLogger(GraphContextService.name);

    constructor(
        private readonly astGraphRepo: AstGraphRepository,
        @Inject(REPOSITORY_SERVICE_TOKEN)
        private readonly repositoryService: IRepositoryService,
        private readonly cli: KodusGraphCli,
    ) {}

    /**
     * Generate context using DB graph as baseline.
     * Parses only changed files, exports base subgraph from DB, runs kodus-graph context.
     */
    async generateContext(
        sandbox: SandboxInstance,
        changedFiles: FileChange[],
        repoId: string,
        baseBranch?: string,
        removedFilePaths?: readonly string[],
    ): Promise<string> {
        if (!sandbox?.run) {
            this.logger.warn({
                message: `[KODUS-GRAPH] generateContext: sandbox has no run method, skipping`,
                context: GraphContextService.name,
                metadata: { repoId },
            });
            return '';
        }

        const filePaths = extractHeadFilePaths(changedFiles);
        if (filePaths.length === 0) {
            this.logger.log({
                message: `[KODUS-GRAPH] generateContext: no analyzable head code files in ${changedFiles?.length ?? 0} changed file(s), skipping`,
                context: GraphContextService.name,
            });
            return '';
        }

        const headFileSet = new Set(filePaths);
        const obsoleteBasePaths = extractObsoleteBasePaths(
            changedFiles,
            headFileSet,
            removedFilePaths,
        );

        try {
            this.logger.log({
                message: `[KODUS-GRAPH] Step 1/4: Installing kodus-graph...`,
                context: GraphContextService.name,
                metadata: { repoId, fileCount: filePaths.length },
            });
            await this.installCli(sandbox);

            this.logger.log({
                message: `[KODUS-GRAPH] Step 2/4: Parsing ${filePaths.length} changed files...`,
                context: GraphContextService.name,
                metadata: { files: filePaths },
            });
            await this.parseHeadFiles(sandbox, filePaths);

            this.logger.log({
                message: `[KODUS-GRAPH] Step 3/4: Exporting subgraph from DB for repo ${repoId}...`,
                context: GraphContextService.name,
            });
            const repo = await this.repositoryService.findById(repoId);
            if (!repo) {
                this.logger.warn({
                    message: `[KODUS-GRAPH] Step 3/4: repo not found by UUID ${repoId}, falling back to legacy`,
                    context: GraphContextService.name,
                });
                return this.generateContextLegacy(
                    sandbox,
                    changedFiles,
                    baseBranch,
                );
            }
            await this.writeBaseGraphToSandbox(
                sandbox,
                repoId,
                filePaths,
                obsoleteBasePaths,
                repo.astGraphSha ?? undefined,
            );

            const diffPath = await this.writeDiffToSandbox(
                sandbox,
                changedFiles,
                headFileSet,
            );
            this.logger.log({
                message: `[KODUS-GRAPH] Step 4/4: Generating prompt context with base graph...`,
                context: GraphContextService.name,
                metadata: { hasDiff: !!diffPath },
            });
            const prompt = await this.runContext(sandbox, filePaths, {
                graphPath: BASE_GRAPH_PATH,
                diffPath,
            });

            this.logger.log({
                message: `[KODUS-GRAPH] Context generated with DB baseline: ${prompt.length} chars`,
                context: GraphContextService.name,
                metadata: {
                    changedFiles: filePaths.length,
                    promptChars: prompt.length,
                    promptPreview: prompt.substring(0, 200),
                },
            });

            return prompt;
        } catch (error) {
            this.logger.warn({
                message: `[KODUS-GRAPH] Failed with DB baseline, falling back to legacy`,
                context: GraphContextService.name,
                error,
                metadata: { repoId, fileCount: filePaths.length },
            });
            return this.generateContextLegacy(
                sandbox,
                changedFiles,
                baseBranch,
            );
        }
    }

    /**
     * Parse changed files and return the raw graph JSON (nodes + edges).
     * Used by EE pipeline to provide structured graph data for content formatting.
     * Returns null on any failure (non-blocking).
     */
    async parseAndGetGraphJson(
        sandbox: SandboxInstance,
        changedFiles: FileChange[],
    ): Promise<{ nodes: any[]; edges: any[] } | null> {
        if (!sandbox?.run) return null;

        const filePaths = extractHeadFilePaths(changedFiles);
        if (filePaths.length === 0) return null;

        try {
            await this.cli.install(sandbox);
            await this.cli.parseFiles(sandbox, filePaths, {
                outPath: GRAPH_PATH,
            });

            const graphContent = await sandbox.readFile(
                `${sandbox.repoDir}/${GRAPH_PATH}`,
                { timeoutMs: 10_000 },
            );
            const json = JSON.parse(graphContent || '{}');
            const nodes = json?.nodes ?? [];
            const edges = json?.edges ?? [];

            this.logger.log({
                message: `[KODUS-GRAPH] Graph JSON extracted: ${nodes.length} nodes, ${edges.length} edges`,
                context: GraphContextService.name,
                metadata: {
                    fileCount: filePaths.length,
                    nodeCount: nodes.length,
                    edgeCount: edges.length,
                },
            });

            return nodes.length > 0 ? { nodes, edges } : null;
        } catch (error) {
            this.logger.warn({
                message: `[KODUS-GRAPH] Failed to parse graph JSON, skipping`,
                context: GraphContextService.name,
                error,
                metadata: { fileCount: filePaths.length },
            });
            return null;
        }
    }

    /**
     * Legacy flow: parse changed files, optionally building a baseline graph
     * from the base branch via `git show` (read-only). Enables contract_diffs
     * without a DB baseline. Falls back gracefully on failure.
     */
    async generateContextLegacy(
        sandbox: SandboxInstance,
        changedFiles: FileChange[],
        baseBranch?: string,
    ): Promise<string> {
        this.logger.log({
            message: `[KODUS-GRAPH] generateContextLegacy called: changedFiles=${changedFiles?.length}, baseBranch=${baseBranch || 'none'}, sandboxType=${sandbox?.type}`,
            context: GraphContextService.name,
        });

        if (!sandbox?.run) {
            this.logger.warn({
                message: `[KODUS-GRAPH] No sandbox available, skipping`,
                context: GraphContextService.name,
            });
            return '';
        }

        const filePaths = extractHeadFilePaths(changedFiles);

        if (filePaths.length === 0) {
            this.logger.log({
                message: `[KODUS-GRAPH] No analyzable head code files in ${changedFiles?.length ?? 0} changed file(s), skipping`,
                context: GraphContextService.name,
            });
            return '';
        }

        const headFileSet = new Set(filePaths);
        const baseFilePaths = extractBaseFilePaths(changedFiles, headFileSet);

        try {
            await this.installCli(sandbox);

            const diffPath = await this.writeDiffToSandbox(
                sandbox,
                changedFiles,
                headFileSet,
            );

            let baseGraphPath: string | undefined;
            if (baseBranch && baseFilePaths.length > 0) {
                baseGraphPath = await this.buildBaseGraphFromGit(
                    sandbox,
                    baseFilePaths,
                    baseBranch,
                );
            }

            const prompt = await this.runContext(sandbox, filePaths, {
                graphPath: baseGraphPath,
                diffPath,
            });

            this.logger.log({
                message: `[KODUS-GRAPH] Context generated: ${prompt.length} chars for ${filePaths.length} changed files (baseGraph=${baseGraphPath ? 'yes' : 'no'})`,
                context: GraphContextService.name,
                metadata: {
                    changedFiles: filePaths.length,
                    promptChars: prompt.length,
                    hasBaseGraph: !!baseGraphPath,
                    baseBranch: baseBranch || 'none',
                    promptPreview: prompt.substring(0, 320),
                },
            });

            return prompt;
        } catch (error) {
            this.logger.warn({
                message: `[KODUS-GRAPH] Failed to generate context`,
                context: GraphContextService.name,
                error,
            });
            // Rethrow so the review stage records CALLGRAPH_FAILED; the stage
            // proceeds without the graph either way.
            throw error;
        }
    }

    /**
     * Build a baseline graph from the base branch using git history.
     * Uses `git show origin/<baseBranch>:<file>` (read-only) to get old versions
     * of changed files, parses them with kodus-graph. Returns undefined on any failure.
     */
    private async buildBaseGraphFromGit(
        sandbox: SandboxInstance,
        filePaths: string[],
        baseBranch: string,
    ): Promise<string | undefined> {
        const BASE_FILES_DIR = `${GRAPH_DIR}/base-files`;

        // Reject branch names that contain characters git wouldn't accept or
        // that would break our shell interpolation. Keeping this as a hard
        // rejection (not an escape) because any legitimate base branch we
        // review fits easily in [A-Za-z0-9._/@+-].
        if (!/^[A-Za-z0-9._\-/@+]+$/.test(baseBranch)) {
            this.logger.warn({
                message: `[KODUS-GRAPH] buildBaseGraphFromGit: baseBranch contains unsupported characters, skipping`,
                context: GraphContextService.name,
                metadata: { baseBranch },
            });
            return undefined;
        }

        try {
            const escapedFiles = filePaths.map(
                (f) => `'${f.replace(/'/g, "'\\''")}'`,
            );
            const fileList = escapedFiles.join(' ');
            // Shell-escape the ref prefix so even if validation above is ever
            // relaxed, the `git show` arg can't be abused. `$f` intentionally
            // stays unquoted so the shell loop variable expands.
            const safeBaseRef = shSingleQuote(`origin/${baseBranch}`);

            const extractResult = await sandbox.run(
                [
                    `cd ${sandbox.repoDir}`,
                    `rm -rf ${BASE_FILES_DIR} && mkdir -p ${BASE_FILES_DIR}`,
                    // `${f%/*}` is POSIX parameter expansion — it strips the
                    // last `/...` from the path without spawning a subshell.
                    // The previous `$(dirname "$f")` form invoked a command
                    // substitution inside the shell loop, which meant a
                    // filename like `dir/$(reboot).txt` would execute in the
                    // sandbox. Parameter expansion is a pure text operation
                    // and can't be abused by filename content.
                    `for f in ${fileList}; do ` +
                        `case "$f" in */*) mkdir -p "${BASE_FILES_DIR}/\${f%/*}" 2>/dev/null ;; esac; ` +
                        `git show ${safeBaseRef}":$f" > "${BASE_FILES_DIR}/$f" 2>/dev/null || rm -f "${BASE_FILES_DIR}/$f"; ` +
                        `done`,
                    `find ${BASE_FILES_DIR} -type f -size +0c | sed 's|^${BASE_FILES_DIR}/||' | sort`,
                ].join(' && '),
                { timeoutMs: 30_000 },
            );

            if (extractResult.exitCode !== 0) {
                this.logger.warn({
                    message: `[KODUS-GRAPH] buildBaseGraphFromGit: extract failed (exit=${extractResult.exitCode})`,
                    context: GraphContextService.name,
                    metadata: {
                        stderr: (extractResult.stderr || '').slice(0, 300),
                    },
                });
                return undefined;
            }

            const extractedFiles = (extractResult.stdout || '')
                .split('\n')
                .map((l) => l.trim())
                .filter(Boolean);

            if (extractedFiles.length === 0) {
                this.logger.log({
                    message: `[KODUS-GRAPH] buildBaseGraphFromGit: no old files found on origin/${baseBranch} (all ${filePaths.length} files are new)`,
                    context: GraphContextService.name,
                });
                return undefined;
            }

            await this.cli.parseFiles(sandbox, extractedFiles, {
                outPath: BASE_GRAPH_PATH,
                repoDir: BASE_FILES_DIR,
                timeoutMs: KODUS_GRAPH_TIMEOUTS.parseFiles,
            });

            this.logger.log({
                message: `[KODUS-GRAPH] buildBaseGraphFromGit: base graph built from ${extractedFiles.length}/${filePaths.length} files on origin/${baseBranch}`,
                context: GraphContextService.name,
                metadata: {
                    baseBranch,
                    extractedFiles: extractedFiles.length,
                    totalFiles: filePaths.length,
                },
            });

            return BASE_GRAPH_PATH;
        } catch (error) {
            this.logger.warn({
                message: `[KODUS-GRAPH] buildBaseGraphFromGit: unexpected error, proceeding without base graph`,
                context: GraphContextService.name,
                error,
            });
            return undefined;
        }
    }

    private async writeBaseGraphToSandbox(
        sandbox: SandboxInstance,
        repoId: string,
        changedFiles: string[],
        obsoleteBasePaths: ReadonlySet<string>,
        sha?: string,
    ): Promise<void> {
        // Seed the DB subgraph query with both HEAD and obsolete base paths so
        // rename-only PRs still pull 1-hop neighbors of the pre-rename file,
        // then strip the obsolete nodes and incident edges before writing.
        const seedFiles = Array.from(
            new Set([...changedFiles, ...obsoleteBasePaths]),
        );
        const rawJsonStr = await this.astGraphRepo.exportSubgraphJsonString(
            repoId,
            seedFiles,
            sha,
        );
        const jsonStr = stripObsoleteBasePathsFromGraphJson(
            rawJsonStr,
            obsoleteBasePaths,
        );
        const baseGraphPath = `${sandbox.repoDir}/${BASE_GRAPH_PATH}`;

        this.logger.log({
            message: `[KODUS-GRAPH] Step 3/4: Subgraph exported: ${jsonStr.length} chars, writing to sandbox at ${baseGraphPath}`,
            context: GraphContextService.name,
            metadata: {
                repoId,
                changedFiles,
                subgraphChars: jsonStr.length,
                sha,
            },
        });

        await sandbox.writeFile(baseGraphPath, jsonStr);
    }

    /**
     * Build a unified diff from changedFiles patches and write it to the sandbox.
     * Used so kodus-graph can filter changed functions by actual diff lines.
     */
    private async writeDiffToSandbox(
        sandbox: SandboxInstance,
        changedFiles: FileChange[],
        allowedHeadFiles?: Set<string>,
    ): Promise<string | undefined> {
        const patches: string[] = [];
        for (const file of changedFiles) {
            if (file.status === 'removed') continue;
            const rawPatch = file.patch || file.patchWithLinesStr;
            if (!rawPatch) continue;
            const filePath = file.filename || file.previous_filename || '';
            if (!filePath) continue;
            if (allowedHeadFiles && !allowedHeadFiles.has(filePath)) continue;

            let patchBody: string;
            if (file.patch) {
                patchBody = file.patch;
            } else {
                // patchWithLinesStr format: "## file: '...'" header + line-numbered content.
                // Strip header and line-number prefix — parseDiffHunks only needs @@ headers.
                patchBody = rawPatch
                    .split('\n')
                    .filter((line) => !line.startsWith('## file:'))
                    .map((line) => {
                        const m = line.match(/^\s*\d+\s([+ -].*)/);
                        return m ? m[1] : line;
                    })
                    .join('\n');
            }

            const oldPath = file.previous_filename || filePath;
            const patchNormalized = patchBody.endsWith('\n')
                ? patchBody
                : `${patchBody}\n`;
            patches.push(
                `--- a/${oldPath}\n+++ b/${filePath}\n${patchNormalized}`,
            );
        }
        if (patches.length === 0) {
            this.logger.warn({
                message: `[KODUS-GRAPH] No patches found in changedFiles, skipping diff write`,
                context: GraphContextService.name,
            });
            return undefined;
        }
        const diffContent = patches.join('\n');
        const diffPath = `${sandbox.repoDir}/${GRAPH_DIR}/pr.diff`;
        await sandbox.run(`mkdir -p ${sandbox.repoDir}/${GRAPH_DIR}`, {
            timeoutMs: 5_000,
        });
        await sandbox.writeFile(diffPath, diffContent);
        this.logger.log({
            message: `[KODUS-GRAPH] Diff written to sandbox: ${diffContent.length} chars, ${patches.length} files`,
            context: GraphContextService.name,
            metadata: {
                diffChars: diffContent.length,
                filesWithPatch: patches.length,
            },
        });
        return `${GRAPH_DIR}/pr.diff`;
    }

    private async installCli(sandbox: SandboxInstance): Promise<void> {
        try {
            await this.cli.install(sandbox);
        } catch (error) {
            if (isTimeoutError(error)) {
                throw new Error(
                    `kodus-graph install timed out: ${error instanceof Error ? error.message : String(error)}`,
                    { cause: error },
                );
            }
            throw error;
        }
    }

    private async parseHeadFiles(
        sandbox: SandboxInstance,
        filePaths: string[],
    ): Promise<void> {
        try {
            await this.cli.parseFiles(sandbox, filePaths, {
                outPath: GRAPH_PATH,
            });
        } catch (error) {
            if (isTimeoutError(error)) {
                throw new Error(
                    `kodus-graph parse timed out: ${error instanceof Error ? error.message : String(error)}`,
                    { cause: error },
                );
            }
            throw error;
        }
    }

    private async runContext(
        sandbox: SandboxInstance,
        filePaths: string[],
        options: { graphPath?: string; diffPath?: string },
    ): Promise<string> {
        try {
            await this.cli.context(sandbox, filePaths, {
                outPath: CONTEXT_OUTPUT_PATH,
                graphPath: options.graphPath,
                diffPath: options.diffPath,
            });
        } catch (error) {
            if (isTimeoutError(error)) {
                throw new Error(
                    `kodus-graph context timed out: ${error instanceof Error ? error.message : String(error)}`,
                    { cause: error },
                );
            }
            throw error;
        }

        // `kodus-graph context` writes --out on every run that exits 0, even
        // when the analysis is empty, so a read that fails here lost the graph:
        // throw for the caller to fall back or record CALLGRAPH_FAILED (#2207).
        try {
            return await sandbox.readFile(
                `${sandbox.repoDir}/${CONTEXT_OUTPUT_PATH}`,
                { timeoutMs: 10_000 },
            );
        } catch (error) {
            throw new Error(
                `kodus-graph context exited 0 but ${CONTEXT_OUTPUT_PATH} could not be read: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error },
            );
        }
    }
}

/** Extensions parsed by `@kodus/kodus-graph@0.3.0` (`EXT_TO_LANG`). */
const KODUS_GRAPH_EXTENSIONS = new Set([
    '.ts',
    '.tsx',
    '.js',
    '.jsx',
    '.mjs',
    '.cjs',
    '.es6',
    '.py',
    '.rb',
    '.go',
    '.java',
    '.kt',
    '.kts',
    '.rs',
    '.cs',
    '.php',
    '.swift',
    '.dart',
    '.scala',
    '.sc',
    '.c',
    '.h',
    '.cc',
    '.cpp',
    '.cxx',
    '.hpp',
    '.hh',
    '.ex',
    '.exs',
    '.sh',
    '.bash',
]);

function isGraphAnalyzableFile(filePath: string): boolean {
    const fileName = filePath.split('/').pop() ?? '';
    const dot = fileName.lastIndexOf('.');
    if (dot <= 0) return false;
    return KODUS_GRAPH_EXTENSIONS.has(fileName.slice(dot).toLowerCase());
}

function extractHeadFilePaths(changedFiles: FileChange[]): string[] {
    const seen = new Set<string>();
    const paths: string[] = [];
    for (const file of changedFiles || []) {
        if (file?.status === 'removed') continue;
        const filePath = file?.filename || file?.previous_filename;
        if (!filePath || !isGraphAnalyzableFile(filePath) || seen.has(filePath)) {
            continue;
        }
        seen.add(filePath);
        paths.push(filePath);
    }
    return paths;
}

/**
 * Paths that existed in the base branch AND still exist at HEAD.
 * Excludes removed files and pre-rename `previous_filename` paths (unless
 * another file now occupies that path at HEAD) because `kodus-graph` merges
 * baseline nodes for every file NOT in `--files`, which would otherwise leave
 * stale pre-rename/deleted symbols in the merged graph.
 */
function extractBaseFilePaths(
    changedFiles: FileChange[],
    headFileSet: ReadonlySet<string>,
): string[] {
    const seen = new Set<string>();
    const paths: string[] = [];
    const add = (filePath?: string) => {
        if (
            !filePath ||
            !headFileSet.has(filePath) ||
            !isGraphAnalyzableFile(filePath) ||
            seen.has(filePath)
        ) {
            return;
        }
        seen.add(filePath);
        paths.push(filePath);
    };
    for (const file of changedFiles || []) {
        if (!file) continue;
        // Include a renamed-away base path when another HEAD file reuses it
        // (even if the HEAD file is `added`), matching DB baseline semantics.
        if (file.previous_filename) {
            add(file.previous_filename);
        }
        if (file.status !== 'added' && file.status !== 'removed') {
            add(file.filename);
        }
    }
    return paths;
}

/**
 * Analyzable base paths that no longer exist at HEAD (removed files and
 * `previous_filename` of renamed files, excluding any path reused at HEAD).
 */
function extractObsoleteBasePaths(
    changedFiles: FileChange[],
    headFileSet: ReadonlySet<string>,
    removedFilePaths?: readonly string[],
): Set<string> {
    const obsolete = new Set<string>();
    const addObsolete = (filePath?: string) => {
        if (
            filePath &&
            isGraphAnalyzableFile(filePath) &&
            !headFileSet.has(filePath)
        ) {
            obsolete.add(filePath);
        }
    };
    for (const file of changedFiles || []) {
        if (!file) continue;
        if (file.previous_filename) {
            addObsolete(file.previous_filename);
        }
        if (file.status === 'removed') {
            addObsolete(file.filename);
        }
    }
    for (const removed of removedFilePaths || []) {
        addObsolete(removed);
    }
    return obsolete;
}

/**
 * Remove nodes/edges for obsolete base paths from an exported DB subgraph JSON.
 * 1-hop neighbor expansion on modified callers can pull renamed-away or deleted
 * files back into `base-graph.json`; stripping them prevents stale symbols from
 * surviving `kodus-graph`'s `mergeGraphs`.
 */
function stripObsoleteBasePathsFromGraphJson(
    jsonStr: string,
    obsoleteBasePaths: ReadonlySet<string>,
): string {
    if (obsoleteBasePaths.size === 0) {
        return jsonStr;
    }
    try {
        const parsed = JSON.parse(jsonStr);
        if (
            !parsed ||
            typeof parsed !== 'object' ||
            !Array.isArray(parsed.nodes) ||
            !Array.isArray(parsed.edges)
        ) {
            return jsonStr;
        }
        const removedQualifiedNames = new Set<string>();
        const nodes = parsed.nodes.filter((node: any) => {
            if (
                node &&
                typeof node.file_path === 'string' &&
                obsoleteBasePaths.has(node.file_path)
            ) {
                if (typeof node.qualified_name === 'string') {
                    removedQualifiedNames.add(node.qualified_name);
                }
                return false;
            }
            return true;
        });
        const edges = parsed.edges.filter((edge: any) => {
            if (!edge) return false;
            if (
                typeof edge.file_path === 'string' &&
                obsoleteBasePaths.has(edge.file_path)
            ) {
                return false;
            }
            if (
                (typeof edge.source_qualified === 'string' &&
                    removedQualifiedNames.has(edge.source_qualified)) ||
                (typeof edge.target_qualified === 'string' &&
                    removedQualifiedNames.has(edge.target_qualified))
            ) {
                return false;
            }
            return true;
        });
        if (
            nodes.length === parsed.nodes.length &&
            edges.length === parsed.edges.length
        ) {
            return jsonStr;
        }
        return JSON.stringify({ ...parsed, nodes, edges });
    } catch {
        return jsonStr;
    }
}

function isTimeoutError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const err = error as { name?: unknown; message?: unknown };
    if (err.name === 'TimeoutError') return true;
    return (
        typeof err.message === 'string' &&
        /\btimed?\s*out\b|deadline exceeded/i.test(err.message)
    );
}
