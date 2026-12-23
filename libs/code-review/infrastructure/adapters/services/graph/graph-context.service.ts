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
 * Bounds on the same-named nodes added to the DB baseline (see
 * writeBaseGraphToSandbox): 500 names the added lines use (called names of
 * non-test files first), and 2000 nodes across them taken round-robin per
 * name, so every name keeps at least four of its definitions (two are enough
 * to stay ambiguous), after those of the classes the added lines call into.
 */
const MAX_BASELINE_NAMES = 500;
const MAX_BASELINE_NAMED_NODES = 2000;

/**
 * Reserved words of the languages kodus-graph parses that no function,
 * method or class can be named after. Dropping them keeps the name budget for
 * identifiers.
 */
const NOT_A_NAME = new Set(
    (
        'if else elif for while do switch case break continue return ' +
        'function func def lambda class struct interface enum import export ' +
        'package namespace new this self super null nil None True False true ' +
        'false undefined void var let const static final public private ' +
        'protected async await yield try catch except finally throw throws ' +
        'not and or in is instanceof typeof extends implements'
    ).split(' '),
);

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
    ): Promise<string> {
        if (!sandbox?.run) {
            this.logger.warn({
                message: `[KODUS-GRAPH] generateContext: sandbox has no run method, skipping`,
                context: GraphContextService.name,
                metadata: { repoId },
            });
            return '';
        }

        const filePaths = extractFilePaths(changedFiles);
        if (filePaths.length === 0) {
            this.logger.warn({
                message: `[KODUS-GRAPH] generateContext: no file paths extracted from ${changedFiles?.length} files`,
                context: GraphContextService.name,
            });
            return '';
        }

        try {
            this.logger.log({
                message: `[KODUS-GRAPH] Step 1/4: Installing kodus-graph...`,
                context: GraphContextService.name,
                metadata: { repoId, fileCount: filePaths.length },
            });
            await this.cli.install(sandbox);

            this.logger.log({
                message: `[KODUS-GRAPH] Step 2/4: Parsing ${filePaths.length} changed files...`,
                context: GraphContextService.name,
                metadata: { files: filePaths },
            });
            await this.cli.parseFiles(sandbox, filePaths, {
                outPath: GRAPH_PATH,
            });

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
                changedFiles,
                repo.astGraphSha ?? undefined,
            );

            const diffPath = await this.writeDiffToSandbox(
                sandbox,
                changedFiles,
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

        const filePaths = extractFilePaths(changedFiles);
        if (filePaths.length === 0) return null;

        try {
            await this.cli.install(sandbox);
            await this.cli.parseFiles(sandbox, filePaths, {
                outPath: GRAPH_PATH,
            });

            return await this.readGraphJson(sandbox);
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
     * Read the graph.json the last parse wrote into the sandbox, for the
     * file-priority scorer. No CLI run: the context build already parsed the
     * changed files. Returns null when no non-empty graph is there.
     */
    async readGraphJson(
        sandbox: SandboxInstance,
    ): Promise<{ nodes: any[]; edges: any[] } | null> {
        if (!sandbox?.run) return null;
        try {
            const graphContent = await sandbox.readFile(
                `${sandbox.repoDir}/${GRAPH_PATH}`,
                { timeoutMs: 10_000 },
            );
            const json = JSON.parse(graphContent || '{}');
            const nodes = json?.nodes ?? [];
            const edges = json?.edges ?? [];
            return nodes.length > 0 ? { nodes, edges } : null;
        } catch {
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

        const filePaths = extractFilePaths(changedFiles);

        if (filePaths.length === 0) {
            this.logger.warn({
                message: `[KODUS-GRAPH] No file paths extracted from ${changedFiles?.length} changed files, skipping`,
                context: GraphContextService.name,
            });
            return '';
        }

        try {
            await this.cli.install(sandbox);

            // Drop any graph.json from a previous run before parsing: if the
            // parse below fails, readGraphJson must not pick up the stale
            // graph and rank files against it as if it were current.
            await sandbox.run(
                `cd ${sandbox.repoDir} && rm -f ${shSingleQuote(GRAPH_PATH)}`,
                { timeoutMs: 5_000 },
            );

            // File ranking (computeFileScores) reads graph.json for the
            // changed files. `context` writes only context.xml, so parse the
            // changed files here as best effort; a missing JSON falls back to
            // size/status ranking alone.
            try {
                await this.cli.parseFiles(sandbox, filePaths, {
                    outPath: GRAPH_PATH,
                });
            } catch (parseError) {
                this.logger.warn({
                    message: `[KODUS-GRAPH] Failed to parse changed files for ranking, continuing without graph JSON`,
                    context: GraphContextService.name,
                    error: parseError,
                    metadata: { fileCount: filePaths.length },
                });
            }

            const diffPath = await this.writeDiffToSandbox(
                sandbox,
                changedFiles,
            );

            let baseGraphPath: string | undefined;
            if (baseBranch) {
                baseGraphPath = await this.buildBaseGraphFromGit(
                    sandbox,
                    filePaths,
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
                        `d="${BASE_FILES_DIR}/\${f%/*}" && ` +
                        `mkdir -p "$d" 2>/dev/null; ` +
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
        fileChanges: FileChange[],
        sha?: string,
    ): Promise<void> {
        // Filtered subgraph: only nodes in changed files + direct neighbors.
        // ~99% reduction vs full export (e.g. ~500 nodes instead of 50k+).
        let jsonStr = await this.astGraphRepo.exportSubgraphJsonString(
            repoId,
            changedFiles,
            sha,
        );

        // The subgraph holds only nodes already linked to the changed files
        // on base, so a call the PR adds to an existing function of an
        // unchanged file resolves to nothing (missing callee, or file="").
        // Add the nodes, not the edges, that carry a name the added lines
        // use, from every file: kodus-graph then resolves those calls as it
        // would against the whole base graph, whatever the language and
        // import form, and a name defined in several files stays ambiguous.
        const { names, total: namesInDiff } = namesInAddedLines(fileChanges);
        let namedNodes = 0;
        if (names.length > 0) {
            // A renamed file's old path is a file this PR deletes: its base
            // nodes would come back as a second definition of every name.
            const excludeFiles = [
                ...new Set([
                    ...changedFiles,
                    ...(fileChanges || [])
                        .map((f) => f.previous_filename)
                        .filter((f): f is string => !!f),
                ]),
            ];
            // What tells which definition of a name a call resolves to. The
            // class of the object an added line calls into settles it. When
            // that class is not in the file's text, these only narrow it
            // down, best first: the types the changed functions take or
            // return, the files the changed code imports or already calls
            // into on base, and every type it names. Each of those can hold
            // more classes than a name's share (a controller that injects 30
            // use cases, the module that lists them). An import of a barrel
            // (index.ts, __init__.py) names a file that defines none of the
            // class's methods; the class's own name reaches it.
            const changed = new Set(changedFiles);
            const headGraph = await this.readGraphJson(sandbox);
            const signatureTypes = typesNamedIn(headGraph?.nodes ?? []);
            const preferTypes = [
                ...new Set([...signatureTypes, ...namesInFiles(fileChanges)]),
            ];
            const subgraph = JSON.parse(jsonStr);
            const fileOf = new Map<string, string>(
                (subgraph.nodes ?? []).map((n: any) => [
                    n?.qualified_name,
                    n?.file_path,
                ]),
            );
            const importedFiles = (headGraph?.edges ?? [])
                .filter((e) => e?.kind === 'IMPORTS')
                .map((e) => e.target_qualified);
            const calledFiles = (subgraph.edges ?? [])
                .filter(
                    (e: any) =>
                        e?.kind === 'CALLS' &&
                        changed.has(fileOf.get(e.source_qualified) ?? ''),
                )
                .map((e: any) => fileOf.get(e.target_qualified));
            const preferFiles = [
                ...new Set(
                    [...importedFiles, ...calledFiles].filter(
                        (f): f is string =>
                            typeof f === 'string' && !!f && !changed.has(f),
                    ),
                ),
            ];
            // The lead left when the file's content was not fetched and its
            // patch does not name the class: the barrel's directory.
            const preferDirs = [
                ...new Set<string>(
                    importedFiles
                        .filter((file) => BARREL_FILE.test(file ?? ''))
                        .map((file) => file.slice(0, file.lastIndexOf('/') + 1))
                        .filter(Boolean),
                ),
            ];
            const nodes: any[] = JSON.parse(
                await this.astGraphRepo.exportNamedNodesJsonString(
                    repoId,
                    names,
                    excludeFiles,
                    MAX_BASELINE_NAMED_NODES,
                    preferFiles,
                    preferTypes,
                    preferDirs,
                    receiverTypesOf(fileChanges),
                    signatureTypes,
                ),
            );
            namedNodes = nodes.length;
            const known = new Set(
                (subgraph.nodes ?? []).map((n: any) => n.qualified_name),
            );
            const added = nodes.filter((n) => !known.has(n.qualified_name));
            if (added.length > 0) {
                subgraph.nodes = [...(subgraph.nodes ?? []), ...added];
                jsonStr = JSON.stringify(subgraph);
            }
        }
        if (
            namesInDiff > names.length ||
            namedNodes >= MAX_BASELINE_NAMED_NODES
        ) {
            this.logger.warn({
                message: `[KODUS-GRAPH] Step 3/4: baseline limit reached, some new calls may resolve to nothing`,
                context: GraphContextService.name,
                metadata: {
                    repoId,
                    namesInDiff,
                    namesQueried: names.length,
                    namedNodes,
                    maxNames: MAX_BASELINE_NAMES,
                    maxNodes: MAX_BASELINE_NAMED_NODES,
                },
            });
        }
        const baseGraphPath = `${sandbox.repoDir}/${BASE_GRAPH_PATH}`;

        this.logger.log({
            message: `[KODUS-GRAPH] Step 3/4: Subgraph exported: ${jsonStr.length} chars, writing to sandbox at ${baseGraphPath}`,
            context: GraphContextService.name,
            metadata: {
                repoId,
                changedFiles,
                baselineNames: names.length,
                namedNodes,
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
    ): Promise<string | undefined> {
        const patches: string[] = [];
        for (const file of changedFiles) {
            const patchBody = unifiedPatchBody(file);
            if (!patchBody) continue;
            const filePath = file.filename || file.previous_filename || '';
            if (!filePath) continue;

            const patchNormalized = patchBody.endsWith('\n')
                ? patchBody
                : `${patchBody}\n`;
            patches.push(
                `--- a/${filePath}\n+++ b/${filePath}\n${patchNormalized}`,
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

    private async runContext(
        sandbox: SandboxInstance,
        filePaths: string[],
        options: { graphPath?: string; diffPath?: string },
    ): Promise<string> {
        await this.cli.context(sandbox, filePaths, {
            outPath: CONTEXT_OUTPUT_PATH,
            graphPath: options.graphPath,
            diffPath: options.diffPath,
        });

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

function extractFilePaths(changedFiles: FileChange[]): string[] {
    return (changedFiles || [])
        .map((f) => f.filename || f.previous_filename)
        .filter(Boolean) as string[];
}

/**
 * The file's patch as unified diff hunks. A provider patch is used as it came;
 * patchWithLinesStr ("## file: '...'" header + line-numbered content) loses
 * its header and line-number prefixes. Empty when the file has no patch.
 */
function unifiedPatchBody(file: FileChange): string {
    if (file.patch) return file.patch;
    if (!file.patchWithLinesStr) return '';
    return file.patchWithLinesStr
        .split('\n')
        .filter((line) => !line.startsWith('## file:'))
        .map((line) => {
            const m = line.match(/^\s*\d+\s([+ -].*)/);
            return m ? m[1] : line;
        })
        .join('\n');
}

/** Test files of the languages kodus-graph parses, by path. */
const TEST_FILE =
    /(^|\/)(__tests__|__mocks__|tests?|spec)\/|\.(spec|test)\.[cm]?[jt]sx?$|_test\.(go|py)$|(^|\/)test_[^/]*\.py$|Tests?\.(java|kt|cs)$/i;

/** Files that re-export what their directory defines. */
const BARREL_FILE = /(^|\/)(index\.[cm]?[jt]sx?|__init__\.pyi?|mod\.rs)$/;

/** Languages whose line comments start with `#`. */
const HASH_COMMENTS = /\.(py|rb|sh|ya?ml|ex|exs|pl|r)$/i;

/** Languages whose strings interpolate `#{...}` (Ruby, Elixir). */
const HASH_INTERPOLATION = /\.(rb|ex|exs)$/i;

/** Languages whose strings interpolate `\(...)` (Swift). */
const PAREN_INTERPOLATION = /\.swift$/i;

/** Languages that write `$` before a variable, but not where a property is read. */
const DOLLAR_VARIABLES = /\.php$/i;

/** The interpolation a file's strings open besides `${...}`, if any. */
type Interpolation = '#{' | '\\(' | undefined;

const IDENTIFIER = /[A-Za-z_$][\w$]*/g;
const CALLED =
    /([A-Za-z_$][\w$]*)\s*(?:<[^()<>]*>)?\s*\(|\bnew\s+([A-Za-z_$][\w$]*)/g;

/**
 * An identifier something is read from or called on: `foo.`, `foo?.`, `foo!.`,
 * `foo->`, `Foo::`, `Foo().`. The dot may open the next line.
 */
const RECEIVER =
    /([A-Za-z_$][\w$]*)\s*(?:\([^()]*\)\s*)?(?:[?!]?\.|->|::)\s*(?=[A-Za-z_$])/g;

/**
 * A string literal with its prefix letters, if any: f, rf (Python), $, $@
 * (C#), ... A tag right before a template (sql`...`) is left as code. A `'`
 * right after a word is an apostrophe (`Don't`, in a heredoc's text).
 */
const STRING_LITERAL =
    /(?:(?<![\w$@])([rRbBuUfF$@]{1,3})|(?<!\w(?=')))(["'`])((?:\\.|(?!\2)[^\\])*)\2/g;

/**
 * The code inside a literal's interpolations: `${...}` in any literal,
 * `{...}` when `braces` (an f/F/$ prefix), where `{{` is a literal brace,
 * and `#{...}` or `\(...)` when the file's language opens them. An escaped
 * character (`\\(`, `\#{`) opens nothing, except in a `raw` literal (r, @),
 * where a backslash escapes nothing (`$@"{root}\{fileName}"`).
 */
function interpolationBodies(
    body: string,
    braces: boolean,
    interpolation: Interpolation,
    raw: boolean,
): string[] {
    const bodies: string[] = [];
    for (let i = 0; i < body.length; i++) {
        let start: number;
        let open = '{';
        let close = '}';
        if (body[i] === '\\') {
            if (interpolation !== '\\(' || body[i + 1] !== '(') {
                if (!raw) i++;
                continue;
            }
            start = i + 2;
            open = '(';
            close = ')';
        } else if (body[i] === '$' && body[i + 1] === '{') start = i + 2;
        else if (
            interpolation === '#{' &&
            body[i] === '#' &&
            body[i + 1] === '{'
        )
            start = i + 2;
        else if (braces && body[i] === '{') {
            if (body[i + 1] === '{') {
                i++;
                continue;
            }
            start = i + 1;
        } else continue;
        let depth = 1;
        let j = start;
        for (; j < body.length && depth > 0; j++) {
            if (body[j] === open) depth++;
            else if (body[j] === close) depth--;
        }
        bodies.push(body.slice(start, depth === 0 ? j - 1 : j));
        i = j - 1;
    }
    return bodies;
}

/**
 * The code without its string literals, keeping the code of their
 * interpolations, where a call is as real as outside a string.
 */
function withoutStringLiterals(
    code: string,
    interpolation: Interpolation,
): string {
    return code.replace(
        STRING_LITERAL,
        (_match, prefix: string | undefined, quote: string, body: string) => {
            // `{...}` interpolates only in a Python f-string or a C# $"".
            const braces = !!prefix && /[fF$]/.test(prefix);
            const raw = !!prefix && /[rR@]/.test(prefix);
            // A Ruby single-quoted string does not interpolate `#{...}`.
            const opens =
                interpolation === '#{' && quote === "'"
                    ? undefined
                    : interpolation;
            const kept = interpolationBodies(body, braces, opens, raw).map(
                (b) => withoutStringLiterals(b, interpolation),
            );
            return kept.length ? ` ${kept.join(' ')} ` : ' ';
        },
    );
}

/**
 * The line up to its `#` comment. A `#` inside a string literal, as in a
 * format spec (f"{v:#x}") or a Ruby "#{...}", is not one. Nor is a `#{` where
 * the language interpolates with it: a heredoc's line carries no quote.
 */
function withoutHashComment(
    line: string,
    interpolation: Interpolation,
): string {
    // `##{n}` is a number sign and an interpolation.
    const comment = interpolation === '#{' ? /#(?!#*\{)/ : /#/;
    let from = 0;
    for (const literal of line.matchAll(STRING_LITERAL)) {
        const hash = line.slice(from, literal.index).search(comment);
        if (hash !== -1) return line.slice(0, from + hash);
        from = literal.index + literal[0].length;
    }
    const hash = line.slice(from).search(comment);
    return hash === -1 ? line : line.slice(0, from + hash);
}

/**
 * The code of an added line, without its string literals (their
 * interpolations kept) and comments, or '' when the line is a comment.
 */
function codeOfAddedLine(
    line: string,
    hashComments: boolean,
    interpolation: Interpolation,
): string {
    const trimmed = line.trimStart();
    if (hashComments) {
        // `//` is floor division and `*`/`**` unpack arguments here.
        return withoutStringLiterals(
            withoutHashComment(line, interpolation),
            interpolation,
        );
    }
    // A doc-comment line is `*` then a space, `/` or nothing: `*cfg = ...`
    // (Go) is code.
    if (/^(\/\/|\/\*|\*(\s|\/|$)|<!--)/.test(trimmed)) return '';
    return withoutStringLiterals(line, interpolation).replace(
        /\/\/.*$|\/\*.*?(\*\/|$)/g,
        ' ',
    );
}

/** The identifiers the nodes' params and return types name, keywords left out. */
function typesNamedIn(nodes: any[]): string[] {
    const types = new Set<string>();
    for (const node of nodes) {
        for (const text of [node?.params, node?.return_type]) {
            if (typeof text !== 'string') continue;
            for (const [name] of text.matchAll(IDENTIFIER))
                if (name.length > 1 && !NOT_A_NAME.has(name)) types.add(name);
        }
    }
    return [...types];
}

/**
 * The identifiers of the changed files (of the patch when a file's content was
 * not fetched), keywords left out: a class a call can resolve to has its name
 * in one of them. Not capped: a cap would drop some of those classes, and the
 * query takes tens of thousands of names.
 */
function namesInFiles(changedFiles: FileChange[]): string[] {
    const names = new Set<string>();
    for (const file of changedFiles || []) {
        const text = file.fileContent || unifiedPatchBody(file);
        for (const [name] of text.matchAll(IDENTIFIER))
            if (name.length > 1 && !NOT_A_NAME.has(name)) names.add(name);
    }
    return [...names];
}

/**
 * The types of the objects the added lines call into, read from the text of
 * the same file: every identifier next to a receiver's name, between commas,
 * semicolons or line ends. That covers `private readonly foo: FooUseCase`,
 * `FooService foo` and `foo = FooService()` without knowing the language; the
 * identifiers that are not types match no node's parent. PHP declares
 * `$foo` and reads `$this->foo`, so its names are compared without the `$`.
 */
function receiverTypesOf(changedFiles: FileChange[]): string[] {
    const types = new Set<string>();
    for (const file of changedFiles || []) {
        const path = file.filename || file.previous_filename || '';
        const plain = (code: string) =>
            DOLLAR_VARIABLES.test(path) ? code.replace(/\$(?=\w)/g, '') : code;
        const receivers = new Set<string>();
        const added = plain(addedCode(file).join('\n'));
        for (const [, name] of added.matchAll(RECEIVER))
            if (!NOT_A_NAME.has(name)) receivers.add(name);
        if (receivers.size === 0) continue;
        const text = plain(file.fileContent || unifiedPatchBody(file));
        for (const segment of text.split(/[\n,;]/)) {
            const found = segment.match(IDENTIFIER) ?? [];
            if (!found.some((name) => receivers.has(name))) continue;
            for (const name of found)
                if (name.length > 1 && !NOT_A_NAME.has(name)) types.add(name);
        }
    }
    return [...types];
}

/** The code of each line the file's patch adds (see codeOfAddedLine). */
function addedCode(file: FileChange): string[] {
    const path = file.filename || file.previous_filename || '';
    const hash = HASH_COMMENTS.test(path);
    const interpolation: Interpolation = HASH_INTERPOLATION.test(path)
        ? '#{'
        : PAREN_INTERPOLATION.test(path)
          ? '\\('
          : undefined;
    return unifiedPatchBody(file)
        .split('\n')
        .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
        .map((line) => codeOfAddedLine(line.slice(1), hash, interpolation))
        .filter((code) => code.trim());
}

/**
 * The identifiers the PR's added lines use, at most MAX_BASELINE_NAMES of
 * them; `total` counts them all. Comments, string literals, keywords and
 * one-letter names are left out. The cap keeps what resolves calls first:
 * names called in non-test files, then the other names of non-test files,
 * then the same two for test files, each in the order they first appear.
 */
export function namesInAddedLines(changedFiles: FileChange[]): {
    names: string[];
    total: number;
} {
    // tiers[0]: called, non-test; [1]: other, non-test; [2], [3]: same for tests
    const tiers = [
        new Set<string>(),
        new Set<string>(),
        new Set<string>(),
        new Set<string>(),
    ];
    const keep = (tier: Set<string>, name: string | undefined) => {
        if (name && name.length > 1 && !NOT_A_NAME.has(name)) tier.add(name);
    };
    for (const file of changedFiles || []) {
        const path = file.filename || file.previous_filename || '';
        const base = TEST_FILE.test(path) ? 2 : 0;
        for (const code of addedCode(file)) {
            for (const m of code.matchAll(CALLED))
                keep(tiers[base], m[1] ?? m[2]);
            for (const [name] of code.matchAll(IDENTIFIER))
                keep(tiers[base + 1], name);
        }
    }
    const ordered = [...new Set(tiers.flatMap((t) => [...t]))];
    return {
        names: ordered.slice(0, MAX_BASELINE_NAMES),
        total: ordered.length,
    };
}
