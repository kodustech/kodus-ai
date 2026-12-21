import { jsonSchema } from 'ai';
import * as path from 'node:path';
import { createLogger } from '@libs/core/log/logger';
import { RemoteCommands } from '@libs/code-review/infrastructure/adapters/services/collectCrossFileContexts.service';
import type { LinkedRepoAccess } from '@libs/ee/linked-repositories';
import { shSingleQuote } from '@libs/code-review/infrastructure/adapters/services/shell-quote';
import { createSubmoduleProbe } from '@libs/code-review/infrastructure/agents/engine/uninitialized-submodules';
import { isLineNumber } from '@libs/sandbox/infrastructure/providers/read-within-root';
import { hasParentDirSegment } from '@libs/sandbox/infrastructure/providers/path-segments';
import {
    isSecretFilePath,
    secretFileRefusal,
    withoutSecretFileLines,
} from '@libs/code-review/infrastructure/agents/engine/secret-files';
import {
    cutLongLines,
    MAX_TOOL_LINE_CHARS,
} from '@libs/code-review/infrastructure/agents/engine/long-lines';
import { scanPrefix } from '@libs/common/utils/tool-output/scan-prefix';
import { timeSync } from '@libs/core/infrastructure/activity/time-sync';
import { beginToolActivity } from '@libs/core/infrastructure/activity/activity-registry';
import {
    findProjectLevelTypeScriptErrors,
    hasLocatedTypeScriptDiagnostic,
    isProjectLevelTypeScriptLine,
    UNVERIFIED_TYPES_MARKER,
} from '@libs/code-review/infrastructure/agents/engine/unverified-typecheck';

const logger = createLogger('AgentTools');

export const MAX_GREP_MATCHES = 50;

/**
 * A grep whose output was cut where every line read so far came from a
 * secret file: there are matches, so "No matches found" would be false.
 */
export const PARTIAL_GREP_NO_VISIBLE_MATCH =
    'Matches were found, but the part of the output that was read only had matches in secret files, which are not shown. Narrow the search with a path, a glob or a more specific regex.';

/**
 * A search stopped at the sandbox's output cap before it printed any match
 * (its stderr filled the cap): whether anything matches is unknown.
 */
export const PARTIAL_GREP_STOPPED_EMPTY =
    'The search was stopped at the output limit before it printed any match, so whether anything matches is unknown. Narrow the search with a path, a glob or a more specific regex.';

/** Appended to a file-name list read from a cut search. */
export const PARTIAL_NAMES_NOTE =
    '... (the search output was cut: more files may match — narrow with a path or glob)';

/**
 * Cap on distinct match GROUPS returned by the rg context search (groups are
 * separated by `--` lines under `-C`). Capping by match groups instead of raw
 * lines — paired with a tighter `-C 2` context — lets the agent see ~10x more
 * distinct locations for the same token budget, so a definition is not buried
 * beyond the cutoff when a symbol has many usages.
 */
export const MAX_GREP_GROUPS = 40;
export const MAX_READ_LENGTH = 8_000;
export const MAX_LIST_LENGTH = 4_000;
export const MAX_SHELL_OUTPUT = 10_000;

/** Cap on docs returned per searchDocs call to keep tool output bounded. */
const MAX_DOCS_OUTPUT_LENGTH = 6_000;

/**
 * Minimal interface for the documentation search capability.
 * Avoids importing DocumentationSearchExaService directly so the factory
 * does not pull exa-js into call sites that don't need it.
 */
export interface DocumentationSearchAdapter {
    searchByFilePlan(
        planByFile: Record<
            string,
            { queryTasks: Array<{ packageName: string; query: string }> }
        >,
        options?: Record<string, unknown>,
    ): Promise<
        Record<
            string,
            Array<{
                query: string;
                title: string;
                url: string;
                snippet: string;
                source: string;
            }>
        >
    >;
    /**
     * True when the search backend is actually usable (e.g. an Exa API key is
     * configured). Lets the agent-visible tool distinguish "no docs exist"
     * from "search is not available right now" instead of silently reporting
     * the former for the latter (#1762).
     */
    isSearchAvailable?: () => boolean;
}

/**
 * Create a tool definition compatible with all AI SDK providers (including Anthropic).
 *
 * Uses `type: 'function'` + `inputSchema` with raw JSON Schema instead of Zod,
 * because Zod v4 + zod-to-json-schema is broken — it generates empty schemas
 * that Anthropic API rejects with "input_schema.type: Field required".
 */
function mkTool(
    desc: string,
    schema: Record<string, any>,
    exec: (args: any) => Promise<string>,
) {
    return {
        type: 'function' as const,
        description: desc,
        inputSchema: jsonSchema(schema),
        execute: exec,
    };
}

/**
 * A tool argument as a line number: absent is 0, a numeric string is read,
 * and with `clampNegative` a negative integer becomes 1. Anything else is
 * null (refused).
 */
function toLineNumber(
    value: unknown,
    { clampNegative = false }: { clampNegative?: boolean } = {},
): number | null {
    if (value === undefined || value === null || value === '') return 0;
    const n =
        typeof value === 'string' && /^\s*-?\d+\s*$/.test(value)
            ? Number(value)
            : value;
    if (clampNegative && Number.isSafeInteger(n) && (n as number) < 0) {
        return 1;
    }
    return isLineNumber(n) ? n : null;
}

function addLineNumbers(content: string, baseLineNumber: number): string {
    return content
        .split('\n')
        .map((line, i) => `${baseLineNumber + i}: ${line}`)
        .join('\n');
}

function shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

function normalizeRepoPath(value: string): string {
    return value.replace(/^\/+/, '').replace(/\/+/g, '/').replace(/\/$/, '');
}

/** A repo path starting with "-" is anchored so `find` reads it as a path. */
function anchorRepoPath(value: string): string {
    return value.startsWith('-') ? `./${value}` : value;
}

function truncateShellOutput(output: string): string {
    if (output.length <= MAX_SHELL_OUTPUT) return output;
    return output.substring(0, MAX_SHELL_OUTPUT) + '\n... (truncated)';
}

function filterDiagnosticsToTarget(
    output: string,
    targetPath: string,
    scopePath?: string,
): string {
    const normalizedTarget = normalizeRepoPath(targetPath || '.');
    const targetBase = path.posix.basename(normalizedTarget);
    const targetDir = path.posix.dirname(normalizedTarget);
    const normalizedScope = scopePath ? normalizeRepoPath(scopePath) : '';
    const scopeDir = normalizedScope ? path.posix.dirname(normalizedScope) : '';

    const markers = [
        normalizedTarget,
        targetBase,
        targetDir !== '.' ? `${targetDir}/` : '',
        scopeDir && scopeDir !== '.' ? `${scopeDir}/` : '',
    ].filter(Boolean);

    const lines = output.split('\n');
    const keep = new Set<number>();

    for (let i = 0; i < lines.length; i++) {
        if (!markers.some((marker) => lines[i].includes(marker))) {
            continue;
        }

        keep.add(i);
        if (i > 0) keep.add(i - 1);
        if (i + 1 < lines.length) keep.add(i + 1);
    }

    if (keep.size === 0) return '';

    return Array.from(keep)
        .sort((a, b) => a - b)
        .map((index) => lines[index])
        .join('\n')
        .trim();
}

/**
 * Build the tool set for the agent from RemoteCommands.
 *
 * When `remoteCommands` is undefined (e.g. trial mode or sandbox
 * unavailable), returns an empty tool set. The agent loop detects the
 * empty case and switches to a self-contained analysis variant.
 *
 * When `linkedRepoAccess` is provided, grep/readFile/listDir accept an
 * optional `repo` param that hops into a pre-configured sibling repository
 * (lazy clone on first access). Path traversal outside the linked root is
 * rejected.
 */
/**
 * Does this tool answer say "there is nothing here"?
 *
 * Shared by every caller that decides whether to attach the
 * uninitialized-submodule note, so a new call site cannot cover a subset and
 * silently reproduce #1939 on the shapes it missed. `remoteCommands.grep`
 * RETURNS `Error: <stderr>` for a missing path rather than throwing
 * (`e2b-sandbox.service.ts`), which is how a `node_modules` lookup fails, so
 * that shape counts as nothing found too.
 *
 * Narrow on purpose: grepping for "No such file or directory" while reviewing
 * error handling must get its real matches back, not a note telling the agent
 * the result is not evidence.
 */
function answersNothing(result: string): boolean {
    return (
        !result.trim() ||
        result === 'No matches found.' ||
        result.startsWith('No files matching') ||
        (result.startsWith('Error') &&
            /no such file or directory|os error 2/i.test(result))
    );
}

interface CallGraphBlock {
    header: string;
    lines: string[];
}

function decodeXmlAttribute(value: string): string {
    return value
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

function xmlAttributes(input: string): Record<string, string> {
    const attrs: Record<string, string> = {};
    for (const match of input.matchAll(/([\w-]+)="([^"]*)"/g)) {
        attrs[match[1]] = decodeXmlAttribute(match[2]);
    }
    return attrs;
}

/**
 * The graph lists only the top callers/callees of a function. Says how many
 * were left out, so a partial list does not read as the complete one.
 */
function omittedNote(
    count: string | undefined,
    shown: number,
    kind: 'callers' | 'callees',
    section: string,
): string[] {
    const total = Number(count);
    if (Number.isFinite(total) && total > shown) {
        const files = section.match(
            /<!--\s*\+\d+ callers in (\d+) files\s*-->/,
        );
        const where = files ? ` in ${files[1]} files` : '';
        return [
            `(+${total - shown} more ${kind}${where} not listed; ${shown} of ${total} shown)`,
        ];
    }
    return [];
}

function parseXmlCallGraph(callGraph: string): CallGraphBlock[] {
    const blocks: CallGraphBlock[] = [];

    for (const changed of callGraph.matchAll(
        /<ChangedFunction\b([^>]*)>([\s\S]*?)<\/ChangedFunction>/g,
    )) {
        const attrs = xmlAttributes(changed[1]);
        if (!attrs.name || !attrs.file) {
            continue;
        }

        const body = changed[2];
        const lines: string[] = [];
        const callersSection = body.match(
            /<Callers\b([^>]*)>([\s\S]*?)<\/Callers>/,
        );
        if (callersSection) {
            // An ambiguous caller is written as an open tag holding its
            // <Alternatives>; a resolved one is self-closing.
            const callers = callersSection[2].matchAll(
                /<Caller\b([^>]*?)\s*(?:\/>|>([\s\S]*?)<\/Caller>)/g,
            );
            let shown = 0;
            for (const caller of callers) {
                const ref = xmlAttributes(caller[1]);
                if (!ref.name || !ref.file || !ref.line) {
                    continue;
                }
                shown++;
                const confidence = ref.confidence
                    ? `, confidence ${ref.confidence}`
                    : '';
                const isOpenTag = caller[2] !== undefined;
                const alternatives = [
                    ...(caller[2] ?? '').matchAll(/<Alt>([^<]*)<\/Alt>/g),
                ]
                    .map((alt) => decodeXmlAttribute(alt[1]).trim())
                    .filter(Boolean);
                const ambiguous = !isOpenTag
                    ? ''
                    : alternatives.length > 0
                      ? `, ambiguous: could also be ${alternatives.join(', ')}`
                      : ', ambiguous';
                lines.push(
                    `← ${ref.name} (${ref.file}:${ref.line}${confidence}${ambiguous})`,
                );
            }
            lines.push(
                ...omittedNote(
                    xmlAttributes(callersSection[1]).count,
                    shown,
                    'callers',
                    callersSection[2],
                ),
            );
        }
        const calleesSection = body.match(
            /<Callees\b([^>]*)>([\s\S]*?)<\/Callees>/,
        );
        if (calleesSection) {
            let shown = 0;
            for (const callee of calleesSection[2].matchAll(
                /<Callee\b([^>]*?)\s*\/>/g,
            )) {
                const ref = xmlAttributes(callee[1]);
                if (!ref.name || !ref.file) {
                    continue;
                }
                shown++;
                const confidence = ref.confidence
                    ? `, confidence ${ref.confidence}`
                    : '';
                lines.push(`→ ${ref.name} (${ref.file}${confidence})`);
            }
            lines.push(
                ...omittedNote(
                    xmlAttributes(calleesSection[1]).count,
                    shown,
                    'callees',
                    calleesSection[2],
                ),
            );
        }

        blocks.push({ header: `${attrs.name} (${attrs.file})`, lines });
    }

    return blocks;
}

const MAX_CALL_GRAPH_MATCHES = 3;

/** The function name of a block header, `name (file)`, lower-cased. */
function blockFunctionName(header: string): string {
    const open = header.lastIndexOf(' (');
    return (open > 0 ? header.slice(0, open) : header).trim().toLowerCase();
}

function lastNameSegment(name: string): string {
    return name.split(/::|[.#]/).pop() ?? name;
}

/**
 * The blocks whose header contains the query, exact matches first: the full
 * name (`Class.method`), then its last segment, then any other substring
 * match, each in the graph's own order. Without the ranking, `get` would
 * return `getAll`, `getById`... ahead of `get` itself.
 */
function rankCallGraphMatches(
    blocks: CallGraphBlock[],
    query: string,
): CallGraphBlock[] {
    const q = query.toLowerCase();
    const qLast = lastNameSegment(q);
    const rank = (block: CallGraphBlock): number => {
        const name = blockFunctionName(block.header);
        if (name === q) return 0;
        if (lastNameSegment(name) === qLast) return 1;
        return 2;
    };
    return blocks
        .filter((b) => b.header.toLowerCase().includes(q))
        .map((block, index) => ({ block, index, rank: rank(block) }))
        .sort((a, b) => a.rank - b.rank || a.index - b.index)
        .map(({ block }) => block);
}

function parseLegacyCallGraph(callGraph: string): CallGraphBlock[] {
    const blocks: CallGraphBlock[] = [];
    for (const raw of callGraph.split('\n')) {
        const line = raw.replace(/\s+$/, '');
        if (!line.trim()) continue;
        const isChild = /^\s+[←→]/.test(line) || /^\s+\(no /.test(line);
        if (isChild && blocks.length > 0) {
            blocks[blocks.length - 1].lines.push(line.trim());
        } else if (!/^Changed functions/i.test(line) && !line.startsWith(' ')) {
            blocks.push({ header: line.trim(), lines: [] });
        }
    }
    return blocks;
}

/** `owner/repo`, each part a GitHub name: no other path, query or segment. */
const REFERENCE_REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * Why readReference refuses `repo`/`path` before any request, or null when
 * both may be read. It reads only the repositories the review was given;
 * anything else would reach whatever the review's token can.
 */
export function refuseReadReference(
    repo: string,
    path: string,
    readable: ReadonlySet<string>,
): string | null {
    const name = repo.trim();
    if (
        !REFERENCE_REPOSITORY.test(name) ||
        name.split('/').some((part) => part === '.' || part === '..')
    ) {
        return `Error: "${repo}" is not a repository name; use "owner/repo".`;
    }
    if (!readable.has(name.toLowerCase())) {
        const list = [...readable].join(', ') || '(none)';
        return `Error: ${name} is not a repository this review can read. Readable: ${list}.`;
    }
    if (path.startsWith('/') || path.split(/[/\\]/).includes('..')) {
        return `Error: "${path}" must be a path inside ${name}.`;
    }
    return null;
}

/**
 * What readReference tells the model when GitHub refuses a read: which
 * repository, path and ref failed, and what to change on the next call. A
 * bare "Could not read" left the model retrying the same wrong branch.
 */
function describeReadReferenceFailure(
    repo: string,
    path: string,
    explicitRef: string | undefined,
    status: number,
    statusText: string,
): string {
    const refLabel = explicitRef
        ? `branch "${explicitRef}"`
        : "the repository's default branch";
    const head = `Error: ${path} was not readable in ${repo} on ${refLabel} (${status} ${statusText}).`;
    if (status !== 404) return head;
    const hint = explicitRef
        ? ' Check the path, or omit the branch parameter to read the default branch.'
        : ' Check the path and the "owner/repo" name, or pass the branch that holds the file.';
    return `${head} Not found: the repository, the path or the branch does not exist, or this integration cannot access the repository.${hint}`;
}

export function buildAgentTools(
    remoteCommands: RemoteCommands | undefined,
    gitHubToken?: string,
    repositoryFullName?: string,
    documentationSearchService?: DocumentationSearchAdapter,
    documentationSearchOptions?: Record<string, unknown>,
    callGraph?: string,
    linkedRepoAccess?: LinkedRepoAccess,
    /** Repositories this review's skills and docs come from (`owner/repo`),
     *  readable through readReference besides the reviewed and linked ones. */
    referenceRepositories: readonly string[] = [],
): Record<string, any> {
    if (!remoteCommands) {
        return {};
    }

    // The sandbox checkout never runs `git submodule update`, so every path a
    // repository declares in `.gitmodules` is an EMPTY directory here. Without
    // this probe, grep/listDir/findFile answer "nothing here" and the agent
    // reads that as "this code does not exist" (#1939). The probe only runs on
    // an already-empty result, and a repo with no `.gitmodules` pays a single
    // failed read for the whole review.
    const submoduleProbe = createSubmoduleProbe(remoteCommands);

    /**
     * Attach the "this was never fetched / never installed" note to a tool
     * answer that found nothing, and ONLY to one that found nothing — a plain
     * empty directory that no `.gitmodules` declares keeps answering plainly
     * empty, and a search that did return results is left untouched.
     *
     * "Found nothing" covers a not-found ERROR as well as an empty answer: an
     * uninitialized submodule directory exists and lists empty, but a
     * `node_modules` path does not exist at all, so the providers answer it
     * with `Error: … No such file or directory`. That is the exact string the
     * reported trace got back before concluding the export was undefined.
     *
     * Never throws: a probe failure must not turn a working tool into an error.
     */
    const withSubmoduleNote = async (
        result: string,
        searchedPath: string,
    ): Promise<string> => {
        // Only the tool's OWN absence answers count. Matching the not-found
        // phrases anywhere in the output would annotate real results: an agent
        // grepping for "No such file or directory" while reviewing error
        // handling would get its matches back with "this empty result is NOT
        // evidence" appended, contradicting the matches it can see.
        if (!answersNothing(result)) return result;
        try {
            const note = await submoduleProbe.explainEmptyResult(searchedPath);
            if (!note) return result;
            return result.trim() ? `${result}\n\n${note}` : note;
        } catch (err) {
            logger.warn({
                message: `Submodule probe failed for "${searchedPath}": ${err instanceof Error ? err.message : String(err)}`,
                context: 'agent-tools.submoduleProbe',
                error: err,
                metadata: { searchedPath },
            });
            return result;
        }
    };

    const linkedReposHint = linkedRepoAccess?.list()?.length
        ? ` Optional repo="<fullName>" searches a linked repository (${linkedRepoAccess
              .list()
              .map((r) => r.repository)
              .join(', ')}).`
        : '';

    /** Resolve optional repo= param to an absolute root, or null for PR repo. */
    const resolveLinkedRoot = async (
        repoArg: unknown,
    ): Promise<
        | { ok: true; rootPath: string | null; repository?: string }
        | { ok: false; error: string }
    > => {
        if (!repoArg || typeof repoArg !== 'string' || !repoArg.trim()) {
            return { ok: true, rootPath: null };
        }
        if (!linkedRepoAccess) {
            return {
                ok: false,
                error: 'No linked repositories configured for this review. Omit the repo parameter to search the PR repository.',
            };
        }
        const cloned = await linkedRepoAccess.ensureCloned(repoArg.trim());
        if (cloned.ok === false) {
            return { ok: false, error: cloned.error };
        }
        return {
            ok: true,
            rootPath: cloned.rootPath,
            repository: cloned.repository,
        };
    };

    /**
     * Join a user-supplied relative path under a linked root, rejecting
     * absolute paths and `..` traversal.
     */
    const safeLinkedPath = (
        rootPath: string,
        relativePath: string,
    ): { ok: true; abs: string } | { ok: false; error: string } => {
        const rel = (relativePath || '.').replace(/^\/+/, '') || '.';
        if (hasParentDirSegment(rel)) {
            return {
                ok: false,
                error: 'Path traversal using ".." is not allowed',
            };
        }
        if (rel.startsWith('/')) {
            return { ok: false, error: 'Absolute paths are not allowed' };
        }
        const abs =
            rel === '.' ? rootPath : `${rootPath.replace(/\/+$/, '')}/${rel}`;
        return { ok: true, abs };
    };

    const tools: Record<string, any> = {
        grep: mkTool(
            'DISCOVERY tool: search the repo for a pattern. Returns "file:line:content" with context. ' +
                'Use grep BEFORE readFile to locate what you need — never read a whole file to find something. ' +
                'Common patterns: grep("methodName\\(") for callers, grep("CONSTANT") for usages, grep("implements X") for implementations, ' +
                'grep("if.*err.*!=.*nil") to check error handling, grep("lock\\|mutex\\|synchronized") to check concurrency. ' +
                'After finding a match, use readFile(file, startLine=line-15, endLine=line+30) for surgical context. ' +
                'Use namesOnly=true for blast-radius (which files are affected). ' +
                'Use excludeTests=true to focus on production code.' +
                linkedReposHint,
            {
                type: 'object',
                properties: {
                    pattern: {
                        type: 'string',
                        description:
                            'Regex pattern to search for. To find callers of a method, use "methodName\\(" (escaping the parenthesis). To find usages of a constant, use the constant name.',
                    },
                    glob: {
                        type: 'string',
                        description:
                            'Optional glob to filter files (e.g. "*.ts", "*.java")',
                    },
                    path: {
                        type: 'string',
                        description: 'Optional directory to scope the search',
                    },
                    namesOnly: {
                        type: 'boolean',
                        description:
                            'Return only file paths instead of matching lines. Useful for blast-radius checks.',
                    },
                    excludeTests: {
                        type: 'boolean',
                        description:
                            'Exclude test and spec files from results. Use this when tracing production callers to avoid noise from test fixtures.',
                    },
                    ...(linkedRepoAccess
                        ? {
                              repo: {
                                  type: 'string',
                                  description:
                                      'Optional linked repository fullName to search instead of the PR repo (e.g. "org/backend-api").',
                              },
                          }
                        : {}),
                },
                required: ['pattern'],
            },
            async (args: any) => {
                const pattern = args.pattern || args.regex || '';
                const glob = args.glob || args.include || undefined;
                const searchPath =
                    (args.path || args.directory || args.dir || '.').replace(
                        /^\/+/,
                        '',
                    ) || '.';
                const namesOnly = args.namesOnly ?? false;
                const excludeTests = args.excludeTests ?? false;
                if (!pattern) {
                    return 'Error: pattern is required';
                }
                // rg reads whatever the sandbox user can: a path climbing out
                // of the checkout would reach other processes' /proc files.
                if (hasParentDirSegment(searchPath)) {
                    return 'Error: Path traversal using ".." is not allowed';
                }

                const linked = await resolveLinkedRoot(args.repo);
                if (linked.ok === false) return `Error: ${linked.error}`;

                // Linked-repo hop: run rg under the cloned root.
                if (linked.rootPath) {
                    if (!remoteCommands.exec) {
                        return 'Error: sandbox exec unavailable for linked-repo search';
                    }
                    try {
                        const safePattern = pattern.replace(/'/g, "'\\''");
                        const safeGlob = glob
                            ? glob.replace(/'/g, "'\\''")
                            : '';
                        const globArg = safeGlob ? ` --glob '${safeGlob}'` : '';
                        const excludeTestsArgs = excludeTests
                            ? ` --glob '!*test*' --glob '!*Test*' --glob '!*spec*' --glob '!*Spec*' --glob '!*__tests__*'`
                            : '';
                        const modeArg = namesOnly ? ' -l' : ' -n -C 2';
                        const relForCd = searchPath === '.' ? '.' : searchPath;
                        // `-e` and `--`: a pattern or path starting with "-"
                        // is never read as an rg flag (`--pre` runs a command).
                        const cdCmd = `cd ${shSingleQuote(linked.rootPath)} && rg${globArg}${excludeTestsArgs}${modeArg} -e '${safePattern}' -- ${shSingleQuote(relForCd)}`;
                        const { stdout, exitCode, truncated } =
                            await remoteCommands.exec(cdCmd);
                        // A run stopped at the output cap carries the kill's
                        // exit code; its partial output is still the answer.
                        if (exitCode >= 2 && !truncated) {
                            return `Error searching linked repo ${linked.repository} for "${pattern}"`;
                        }
                        // Secret files leave before the cap, so their matches
                        // never use up the result limit. The filter reads a
                        // bounded head only: rg -C 2 over a big repo can print
                        // hundreds of MB, and the filter is synchronous.
                        const { text: head, unread } = scanPrefix(stdout);
                        const raw = withoutSecretFileLines(head).trim();
                        const partial = unread > 0 || !!truncated;
                        if (!raw && partial) {
                            return head.trim()
                                ? PARTIAL_GREP_NO_VISIBLE_MATCH
                                : PARTIAL_GREP_STOPPED_EMPTY;
                        }
                        if ((exitCode === 1 && !truncated) || !raw) {
                            return `No matches found in linked repo ${linked.repository}.`;
                        }
                        const more = partial ? '+' : '';
                        // Tag paths so the agent knows which repo they came from.
                        const tagged = raw
                            .split('\n')
                            .map((line) =>
                                line && !line.startsWith('--')
                                    ? `[${linked.repository}] ${line}`
                                    : line,
                            )
                            .join('\n');
                        if (namesOnly) {
                            const names = tagged
                                .split('\n')
                                .slice(0, MAX_GREP_MATCHES)
                                .join('\n');
                            return partial
                                ? `${names}\n${PARTIAL_NAMES_NOTE}`
                                : names;
                        }
                        const groups = tagged.split(/\n--\n/);
                        if (groups.length > MAX_GREP_GROUPS) {
                            return (
                                groups
                                    .slice(0, MAX_GREP_GROUPS)
                                    .join('\n--\n') +
                                `\n... (${groups.length - MAX_GREP_GROUPS}${more} more matches hidden — narrow with a more specific regex)`
                            );
                        }
                        return partial
                            ? `${tagged}\n... (more matches hidden — narrow with a more specific regex)`
                            : tagged;
                    } catch (err) {
                        // Kody rule: never swallow — the agent sees the string,
                        // operators need the log (repo + pattern for tracing).
                        logger.warn({
                            message: `[LINKED-REPO] grep failed in ${linked.repository}: ${err instanceof Error ? err.message : String(err)}`,
                            context: 'agent-tools.grep',
                            error: err,
                            metadata: {
                                repository: linked.repository,
                                pattern,
                            },
                        });
                        return `Error searching linked repo ${linked.repository}: ${err instanceof Error ? err.message : String(err)}`;
                    }
                }

                // Use rg directly in sandbox for richer output (-n, -C 5)
                if (remoteCommands.exec) {
                    try {
                        const safePattern = pattern.replace(/'/g, "'\\''");
                        const safePath = searchPath.replace(/'/g, "'\\''");
                        const safeGlob = glob
                            ? glob.replace(/'/g, "'\\''")
                            : '';
                        const globArg = safeGlob ? ` --glob '${safeGlob}'` : '';
                        const excludeTestsArgs = excludeTests
                            ? ` --glob '!*test*' --glob '!*Test*' --glob '!*spec*' --glob '!*Spec*' --glob '!*__tests__*'`
                            : '';
                        const modeArg = namesOnly ? ' -l' : ' -n -C 2';
                        // `-e` and `--`: a pattern or path starting with "-"
                        // is never read as an rg flag (`--pre` runs a command).
                        const cmd = `rg${globArg}${excludeTestsArgs}${modeArg} -e '${safePattern}' -- '${safePath}'`;
                        const { stdout, exitCode, truncated } =
                            await remoteCommands.exec(cmd);
                        // exit code 1 with "not allowed" = blocked by sandbox, fall through to fallback
                        if (exitCode === 1 && stdout.includes('not allowed')) {
                            throw new Error('rg blocked by sandbox');
                        }
                        // exit code >= 2 = a real ripgrep error (e.g. invalid
                        // regex). Now that exec surfaces the true exit code
                        // instead of throwing, we must distinguish this from a
                        // no-match (exit 1); fall through to the fallback so the
                        // model gets a real error rather than a misleading
                        // "No matches found."
                        // A run stopped at the output cap carries the kill's
                        // exit code: read what it printed instead of falling
                        // back to a second, full rg run.
                        if (exitCode >= 2 && !truncated) {
                            throw new Error('rg error');
                        }
                        // Secret files leave before the cap, so their matches
                        // never use up the result limit. The filter reads a
                        // bounded head only: rg -C 2 over a big repo can print
                        // hundreds of MB, and the filter is synchronous.
                        const { text: head, unread } = scanPrefix(stdout);
                        const raw = withoutSecretFileLines(head).trim();
                        const partial = unread > 0 || !!truncated;
                        const more = partial ? '+' : '';
                        // Matches exist, but none in the part that was read
                        // survived the secret filter: not "no matches".
                        if (!raw && partial) {
                            return head.trim()
                                ? PARTIAL_GREP_NO_VISIBLE_MATCH
                                : PARTIAL_GREP_STOPPED_EMPTY;
                        }
                        // exit code 1 = no matches (not an error)
                        if ((exitCode === 1 && !truncated) || !raw) {
                            return withSubmoduleNote(
                                'No matches found.',
                                searchPath,
                            );
                        }
                        if (exitCode === 0 || truncated) {
                            if (namesOnly) {
                                const names = raw
                                    .split('\n')
                                    .slice(0, MAX_GREP_MATCHES)
                                    .join('\n');
                                return partial
                                    ? `${names}\n${PARTIAL_NAMES_NOTE}`
                                    : names;
                            }
                            // Cap by match GROUPS (rg separates them with `--`
                            // under -C), not raw lines, so many distinct match
                            // locations survive the cutoff instead of a few
                            // context-heavy blocks.
                            const groups = raw.split(/\n--\n/);
                            if (groups.length > MAX_GREP_GROUPS) {
                                return (
                                    groups
                                        .slice(0, MAX_GREP_GROUPS)
                                        .join('\n--\n') +
                                    `\n... (${groups.length - MAX_GREP_GROUPS}${more} more matches hidden — narrow with a more specific regex, glob='*.ts', path=<subdir>, or excludeTests=true)`
                                );
                            }
                            return partial
                                ? `${raw}\n... (more matches hidden — narrow with a more specific regex, glob='*.ts', path=<subdir>, or excludeTests=true)`
                                : raw;
                        }
                    } catch {
                        // rg not available, fall through to remoteCommands.grep
                    }
                }

                // Fallback: remoteCommands.grep (no context lines)
                let result: string;
                try {
                    result = await remoteCommands.grep(
                        pattern,
                        searchPath,
                        glob,
                    );
                } catch (err) {
                    // A "no such file" here is how a `node_modules` lookup
                    // fails, so it goes through the note too (#1939).
                    return withSubmoduleNote(
                        `Error searching for "${pattern}": ${err instanceof Error ? err.message : String(err)}`,
                        searchPath,
                    );
                }
                // A bounded head only, as in the rg path above.
                const scanned = scanPrefix(result);
                const more = scanned.unread > 0 ? '+' : '';
                result = withoutSecretFileLines(scanned.text);
                if (!result.trim() && scanned.unread > 0) {
                    return PARTIAL_GREP_NO_VISIBLE_MATCH;
                }
                if (namesOnly) {
                    // The note has to come BEFORE the file-name mapping, and
                    // on the SAME predicate the note itself uses. An empty
                    // answer maps to an empty answer; worse, `Error: ... No
                    // such file or directory` — what a missing `node_modules`
                    // returns — maps to the bare literal `Error`, losing both
                    // the marker and the message.
                    if (answersNothing(result)) {
                        return withSubmoduleNote(result, searchPath);
                    }
                    // A provider error answer is not a list of file names.
                    // `remoteCommands.grep` returns `Error: <stderr>` for
                    // every ripgrep exit >= 2 — an invalid regex, a
                    // permission failure — and the mapping below would
                    // reduce it to the bare literal `Error`, destroying the
                    // message the agent needs to fix its own call. The `: `
                    // keeps real match lines like `ErrorBoundary.tsx:12:`.
                    if (result.startsWith('Error: ')) return result;
                    const files = [
                        ...new Set(
                            result
                                .split('\n')
                                .map((line) => line.split(':')[0])
                                .filter(Boolean),
                        ),
                    ];
                    const names = files.slice(0, MAX_GREP_MATCHES).join('\n');
                    return scanned.unread > 0
                        ? `${names}\n${PARTIAL_NAMES_NOTE}`
                        : names;
                }
                const lines = result.split('\n');
                if (lines.length > MAX_GREP_MATCHES) {
                    result =
                        lines.slice(0, MAX_GREP_MATCHES).join('\n') +
                        `\n... (${lines.length - MAX_GREP_MATCHES}${more} more matches hidden — narrow with a more specific regex, glob='*.ts', path=<subdir>, or excludeTests=true)`;
                } else if (scanned.unread > 0) {
                    result += `\n... (more matches hidden — narrow with a more specific regex, glob='*.ts', path=<subdir>, or excludeTests=true)`;
                }
                return withSubmoduleNote(result, searchPath);
            },
        ),

        readFile: mkTool(
            'Read file contents with injected line numbers. Always use startLine/endLine from grep results or diff @@ markers. ' +
                'Rule of thumb: readFile(file, startLine=grepLine-20, endLine=grepLine+30) gives enough context to understand a caller. ' +
                'Only read the full file when it is small (<150 lines). Never read a whole file to find a method — grep first. ' +
                'Before each read, know the exact unanswered question this range will answer. ' +
                'Do not reread highly overlapping ranges of the same file just to gain confidence; only do it when a new symbol, caller/callee, or branch requires one more targeted read.' +
                linkedReposHint,
            {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: 'File path relative to repo root',
                    },
                    startLine: {
                        type: 'number',
                        description:
                            'Start line (1-based). Use this to read around the changed lines (e.g. 50 lines before/after the diff)',
                    },
                    endLine: {
                        type: 'number',
                        description: 'End line (1-based)',
                    },
                    ...(linkedRepoAccess
                        ? {
                              repo: {
                                  type: 'string',
                                  description:
                                      'Optional linked repository fullName to read from instead of the PR repo.',
                              },
                          }
                        : {}),
                },
                required: ['path'],
            },
            async (args: any) => {
                // Tolerate models sending file/filePath instead of path
                let filePath: string =
                    args.path || args.filePath || args.file || '';
                // The schema is not enforced at runtime: a model may send a
                // numeric string, or anything else. Only line numbers reach
                // the sandbox, which builds a sed address from them.
                // `startLine=grepLine-20` near the top of a file is below 1:
                // it means "from the first line".
                const startLine = toLineNumber(
                    args.startLine ?? args.start_line,
                    { clampNegative: true },
                );
                const endLine = toLineNumber(args.endLine ?? args.end_line);
                if (startLine === null || endLine === null) {
                    return 'Error: startLine and endLine must be non-negative integers (line numbers).';
                }
                // Strip leading slash — paths are relative to repo root
                filePath = filePath.replace(/^\/+/, '');
                if (!filePath) {
                    return 'Error: path is required';
                }

                const linked = await resolveLinkedRoot(args.repo);
                if (linked.ok === false) return `Error: ${linked.error}`;

                // Linked-repo hop: the provider's own read, rooted at the
                // clone, refuses a symlink and a path that leaves it, exactly
                // as it does for the PR's repository.
                if (linked.rootPath) {
                    const target = safeLinkedPath(linked.rootPath, filePath);
                    if (target.ok === false) return `Error: ${target.error}`;
                    try {
                        const stdout = await remoteCommands.read(
                            filePath,
                            startLine,
                            endLine,
                            linked.rootPath,
                        );
                        if (!stdout) {
                            return startLine > 0
                                ? `readFile: no content in [${linked.repository}] ${filePath} for the requested range`
                                : `readFile: [${linked.repository}] ${filePath} is empty (0 bytes).`;
                        }
                        const baseLineNumber = startLine > 0 ? startLine : 1;
                        const numbered = addLineNumbers(stdout, baseLineNumber);
                        const header = `[linked repo: ${linked.repository} — evidence only; do NOT set relevantFile to this path]\n`;
                        if (numbered.length > MAX_READ_LENGTH) {
                            const head = numbered.slice(0, MAX_READ_LENGTH);
                            const lastNewline = head.lastIndexOf('\n');
                            const shown =
                                lastNewline > 0
                                    ? head.slice(0, lastNewline)
                                    : head;
                            return (
                                header +
                                shown +
                                `\n... (truncated — call readFile with a narrower range)`
                            );
                        }
                        return header + numbered;
                    } catch (err) {
                        logger.warn({
                            message: `[LINKED-REPO] readFile failed for ${filePath} in ${linked.repository}: ${err instanceof Error ? err.message : String(err)}`,
                            context: 'agent-tools.readFile',
                            error: err,
                            metadata: {
                                repository: linked.repository,
                                filePath,
                            },
                        });
                        return `Error reading ${filePath} from linked repo ${linked.repository}: ${err instanceof Error ? err.message : String(err)}`;
                    }
                }

                let result: string;
                try {
                    result = await remoteCommands.read(
                        filePath,
                        startLine,
                        endLine,
                    );
                } catch (err) {
                    const base = `Error reading ${filePath}: ${err instanceof Error ? err.message : String(err)}`;
                    // Suggest near-miss filenames from the parent dir so the model
                    // corrects the path instead of re-guessing (retry cascade).
                    try {
                        const slash = filePath.lastIndexOf('/');
                        const dir = slash > 0 ? filePath.slice(0, slash) : '.';
                        const wanted = (
                            slash > 0 ? filePath.slice(slash + 1) : filePath
                        ).toLowerCase();
                        const listing = await remoteCommands.listDir(dir, 1);
                        const similar = listing
                            .split('\n')
                            .map((l) => l.trim())
                            .filter(Boolean)
                            .filter((name) => {
                                const b = (
                                    name.split('/').pop() || ''
                                ).toLowerCase();
                                return (
                                    b.length > 0 &&
                                    (b.includes(wanted) || wanted.includes(b))
                                );
                            })
                            .slice(0, 3);
                        if (similar.length > 0) {
                            return `${base}\nDid you mean: ${similar.join(', ')}?`;
                        }
                    } catch {
                        // listing failed — return the base error alone
                    }
                    return base;
                }
                if (!result && result !== '') {
                    return `Error: readFile returned ${typeof result} for ${filePath}`;
                }
                // An empty string means the read produced no content: either a
                // range that starts past end-of-file, or a genuinely empty file.
                // Return a clear signal instead of a blank numbered line
                // ("500: ") the model could misread as "this line is blank".
                if (result === '') {
                    if (startLine > 0) {
                        return `readFile: no content in ${filePath} for the requested range (startLine=${startLine}${endLine ? `, endLine=${endLine}` : ''}). The file likely has fewer than ${startLine} lines — re-read without startLine/endLine, or with a smaller startLine.`;
                    }
                    return `readFile: ${filePath} is empty (0 bytes).`;
                }
                const baseLineNumber = startLine > 0 ? startLine : 1;
                const numbered = addLineNumbers(result, baseLineNumber);
                if (numbered.length > MAX_READ_LENGTH) {
                    // Cut on a line boundary so we can hand the model an exact
                    // resume point instead of a vague "read the rest".
                    const head = numbered.slice(0, MAX_READ_LENGTH);
                    const lastNewline = head.lastIndexOf('\n');
                    const shown =
                        lastNewline > 0 ? head.slice(0, lastNewline) : head;
                    const shownLines = shown.split('\n').length;
                    const lastShown = baseLineNumber + shownLines - 1;
                    return (
                        shown +
                        `\n... (showing lines ${baseLineNumber}-${lastShown}; file continues — call readFile(startLine=${lastShown + 1}) to read more)`
                    );
                }
                return numbered;
            },
        ),

        listDir: mkTool(
            'List files and directories. Use maxDepth to control recursion (default 2).' +
                linkedReposHint,
            {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: 'Directory path (default: ".")',
                    },
                    maxDepth: {
                        type: 'number',
                        description: 'Max recursion depth (default: 2, max: 4)',
                    },
                    ...(linkedRepoAccess
                        ? {
                              repo: {
                                  type: 'string',
                                  description:
                                      'Optional linked repository fullName to list instead of the PR repo.',
                              },
                          }
                        : {}),
                },
            },
            async (args: any) => {
                const dirPath =
                    (args.path || args.directory || args.dir || '.').replace(
                        /^\/+/,
                        '',
                    ) || '.';
                const depth = Math.min(args.maxDepth || args.max_depth || 2, 4);

                const linked = await resolveLinkedRoot(args.repo);
                if (linked.ok === false) return `Error: ${linked.error}`;

                if (linked.rootPath) {
                    if (!remoteCommands.exec) {
                        return 'Error: sandbox exec unavailable for linked-repo listDir';
                    }
                    const target = safeLinkedPath(linked.rootPath, dirPath);
                    if (target.ok === false) return `Error: ${target.error}`;
                    try {
                        const { stdout } = await remoteCommands.exec(
                            `find ${shSingleQuote(target.abs)} -maxdepth ${depth} -type f`,
                        );
                        let result = stdout || '';
                        const IGNORE_DIRS = [
                            'node_modules',
                            '.git',
                            'dist',
                            'build',
                            '.next',
                            '__pycache__',
                            'coverage',
                            '.turbo',
                            'vendor',
                            '.cache',
                        ];
                        result = result
                            .split('\n')
                            .filter(
                                (line) =>
                                    !IGNORE_DIRS.some((dir) =>
                                        line.includes(dir),
                                    ),
                            )
                            .map((line) =>
                                line
                                    ? `[${linked.repository}] ${line.replace(
                                          linked.rootPath! + '/',
                                          '',
                                      )}`
                                    : line,
                            )
                            .join('\n');
                        if (result.length > MAX_LIST_LENGTH) {
                            result =
                                result.substring(0, MAX_LIST_LENGTH) +
                                `\n... (truncated)`;
                        }
                        return (
                            result || `(empty) linked repo ${linked.repository}`
                        );
                    } catch (err) {
                        return `Error listing linked repo ${linked.repository}: ${err instanceof Error ? err.message : String(err)}`;
                    }
                }

                let result: string;
                try {
                    result = await remoteCommands.listDir(dirPath, depth);
                } catch (err) {
                    // Same contract as grep/readFile above: a failed listing is
                    // reported to the model as a tool error, never thrown past
                    // the tool boundary. Reachable since the null sandbox stopped
                    // answering '' for a repository it cannot see (#1826).
                    return withSubmoduleNote(
                        `Error listing ${dirPath}: ${err instanceof Error ? err.message : String(err)}`,
                        dirPath,
                    );
                }
                // Filter out common noise directories, and the astGrep tool's
                // scratch directory while a call is using it.
                const IGNORE_DIRS = [
                    '.kody-ast-grep-',
                    'node_modules',
                    '.git',
                    'dist',
                    'build',
                    '.next',
                    '__pycache__',
                    'coverage',
                    '.turbo',
                    'vendor',
                    '.cache',
                ];
                result = result
                    .split('\n')
                    .filter(
                        (line) =>
                            !IGNORE_DIRS.some((dir) => line.includes(dir)),
                    )
                    .join('\n');
                if (result.length > MAX_LIST_LENGTH) {
                    result =
                        result.substring(0, MAX_LIST_LENGTH) +
                        `\n... (truncated — pass a more specific path or a lower maxDepth to narrow the listing)`;
                }
                return withSubmoduleNote(result, dirPath);
            },
        ),

        findFile: mkTool(
            'Find files by name or glob pattern. Use this to locate files before reading them.',
            {
                type: 'object',
                properties: {
                    pattern: {
                        type: 'string',
                        description:
                            'File name or glob pattern (e.g. "config.ts", "*.test.go", "schema")',
                    },
                    path: {
                        type: 'string',
                        description: 'Directory to search in (default: ".")',
                    },
                    extension: {
                        type: 'string',
                        description:
                            'Filter by extension (e.g. "ts", "go", "rb")',
                    },
                },
                required: ['pattern'],
            },
            async (args: any) => {
                const pattern = args.pattern || '';
                if (!pattern) {
                    return 'Error: pattern is required';
                }
                const searchPath =
                    (args.path || '.').replace(/^\/+/, '') || '.';
                const ext = args.extension || args.ext || '';
                const safePattern = pattern.replace(/'/g, "'\\''");
                // A path starting with "-" would be read as an fd option or a
                // find expression (`-delete`): anchor it to the checkout.
                const safePath = (
                    searchPath.startsWith('-') ? `./${searchPath}` : searchPath
                ).replace(/'/g, "'\\''");
                const safeExt = ext ? ext.replace(/'/g, "'\\''") : '';
                const extArg = safeExt ? ` -e '${safeExt}'` : '';

                try {
                    // Try fd first (fast, .gitignore aware), then find as fallback
                    if (remoteCommands.exec) {
                        // Try fd with --glob for precise matching
                        try {
                            const globPattern =
                                safePattern.includes('*') ||
                                safePattern.includes('?')
                                    ? safePattern
                                    : `*${safePattern}*`;
                            const fdCmd = `fd --glob --type f --max-results 30${extArg} -- '${globPattern}' '${safePath}'`;
                            const { stdout, exitCode } =
                                await remoteCommands.exec(fdCmd);
                            // Only trust output on a clean exit. exec merges
                            // stderr into stdout, so a missing `fd` binary yields
                            // a non-zero exit with "fd: command not found" in
                            // stdout — returning that here would ship the error
                            // as if it were a file list and skip the fallbacks.
                            if (exitCode === 0 && stdout.trim()) {
                                return stdout.trim();
                            }
                        } catch {
                            // fd not available, try find
                        }
                        // Fallback to find — keep wildcards the user passed in;
                        // `-iname` understands `*` and `?` natively, so stripping
                        // them would break any glob search (e.g. `*.ts` would
                        // match foo.tsx and foo.ts.bak). Only wrap with `*…*`
                        // when the pattern has no wildcards at all, mirroring
                        // the fd path above.
                        try {
                            const globPattern =
                                safePattern.includes('*') ||
                                safePattern.includes('?')
                                    ? safePattern
                                    : `*${safePattern}*`;
                            const findCmd = `find '${safePath}' -type f -iname '${globPattern}'`;
                            const { stdout, exitCode, truncated } =
                                await remoteCommands.exec(findCmd);
                            // Same guard as fd: only return on a clean exit so a
                            // find error (or missing binary) falls through to the
                            // listDir fallback instead of being returned as data.
                            // A walk the exec cap stopped (exit -1) found more
                            // than 30 files already: the listDir fallback below
                            // filters literally and would answer "No files
                            // matching" for a glob such as *.test.ts.
                            if (exitCode === 0 && !truncated && stdout.trim()) {
                                const lines = stdout.trim().split('\n');
                                return lines.slice(0, 30).join('\n');
                            }
                            if (truncated) {
                                // The cut can end mid-name, and stderr counts
                                // toward the cap too: keep whole names (a last
                                // one without its newline may be cut), and say
                                // the list may be short when it is.
                                const lines = stdout.split('\n');
                                const whole = lines
                                    .slice(0, -1)
                                    .filter((line) => line.trim());
                                if (whole.length >= 30) {
                                    return whole.slice(0, 30).join('\n');
                                }
                                // Not "no match": the walk was stopped before
                                // it could say, and the literal listDir
                                // fallback below cannot match a glob.
                                return whole.length > 0
                                    ? `${whole.join('\n')}\n${PARTIAL_NAMES_NOTE}`
                                    : `The search for "${pattern}" was cut before it listed a whole file name — narrow it with a path or glob.`;
                            }
                        } catch {
                            // find also failed, fall through to listDir
                        }
                    }

                    // Fallback: listDir + filter (slower, no .gitignore)
                    let allFiles: string;
                    try {
                        allFiles = await remoteCommands.listDir(searchPath, 4);
                    } catch (err) {
                        // See the listDir tool above: tool errors are reported,
                        // not thrown past the boundary (#1826).
                        return withSubmoduleNote(
                            `Error searching for files under ${searchPath}: ${err instanceof Error ? err.message : String(err)}`,
                            searchPath,
                        );
                    }
                    const matching = allFiles
                        .split('\n')
                        .filter(
                            (f: string) =>
                                f.trim() &&
                                f
                                    .toLowerCase()
                                    .includes(pattern.toLowerCase()) &&
                                (!ext || f.endsWith(`.${ext}`)),
                        );
                    if (matching.length === 0) {
                        return withSubmoduleNote(
                            `No files matching "${pattern}" in ${searchPath}`,
                            searchPath,
                        );
                    }

                    if (matching.length > 30) {
                        return (
                            matching.slice(0, 30).join('\n') +
                            `\n... (${matching.length - 30} more files)`
                        );
                    }
                    return matching.join('\n');
                } catch (err) {
                    return `Error finding files: ${err instanceof Error ? err.message : String(err)}`;
                }
            },
        ),
    };

    // Add exec-based tools if available
    if (remoteCommands.exec) {
        const exec = remoteCommands.exec;

        const findNearestProjectFile = async (
            targetPath: string,
            exactNames: string[] = [],
            globPattern?: string,
        ): Promise<string | null> => {
            const normalizedTarget = anchorRepoPath(
                normalizeRepoPath(targetPath || '.'),
            );
            const exactChecks = exactNames
                .map(
                    (name) =>
                        `if [ -f "$dir/${name}" ]; then printf '%s\\n' "$dir/${name}"; exit 0; fi`,
                )
                .join('\n');
            const globCheck = globPattern
                ? `
match=$(find "$dir" -maxdepth 1 -type f -name ${shellQuote(globPattern)} | sort | head -1)
if [ -n "$match" ]; then printf '%s\\n' "$match"; exit 0; fi`
                : '';

            const script = `
target=${shellQuote(normalizedTarget || '.')}
if [ -f "$target" ]; then
  dir=$(dirname "$target")
else
  dir="$target"
fi
while true; do
${exactChecks}
${globCheck}
  if [ "$dir" = "." ] || [ "$dir" = "/" ]; then
    break
  fi
  next=$(dirname "$dir")
  if [ "$next" = "$dir" ]; then
    break
  fi
  dir="$next"
done
${exactNames
    .map(
        (name) =>
            `if [ -f ${shellQuote(name)} ]; then printf '%s\\n' ${shellQuote(name)}; exit 0; fi`,
    )
    .join('\n')}
`;

            try {
                const { stdout } = await exec(script);
                return stdout?.trim() || null;
            } catch {
                return null;
            }
        };

        const collectTargetFiles = async (
            targetPath: string,
            extension: string,
            maxFiles: number,
        ): Promise<string[]> => {
            const normalizedTarget = anchorRepoPath(
                normalizeRepoPath(targetPath || '.'),
            );
            const safeTarget = shellQuote(normalizedTarget || '.');
            const safePattern = shellQuote(`*${extension}`);
            const script = `
target=${safeTarget}
if [ -f "$target" ]; then
  printf '%s\\n' "$target"
else
  find "$target" -maxdepth 3 -type f -name ${safePattern} 2>/dev/null | head -${maxFiles}
fi
`;

            try {
                const { stdout } = await exec(script);
                return stdout
                    .split('\n')
                    .map((line) => line.trim())
                    .filter(Boolean);
            } catch {
                return [];
            }
        };

        tools.checkTypes = mkTool(
            'Run a local type checker, compiler, or linter for a file or directory. Auto-detects language and scopes ' +
                'checks to the nearest package/project when possible (for example nearest tsconfig, go.mod, Cargo.toml, or .csproj). ' +
                'Use this to confirm concrete type errors, compile errors, wiring issues, and import problems.',
            {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description:
                            'File or directory to check (default: entire repo). Example: "src/api/paginator.py"',
                    },
                },
            },
            async (args: any) => {
                const target = anchorRepoPath(
                    normalizeRepoPath(args.path || '.') || '.',
                );
                const safeTarget = shellQuote(target);

                // Detect which languages exist
                let fileList: string;
                try {
                    const { stdout } = await exec(
                        `[ -f ${safeTarget} ] && printf '%s\\n' ${safeTarget} || find ${safeTarget} -maxdepth 3 -type f 2>/dev/null | head -50`,
                    );
                    fileList = stdout;
                } catch {
                    return 'Could not scan files in target path.';
                }

                const results: string[] = [];
                // Track whether a real compiler/linter actually executed, as
                // opposed to being absent from the sandbox. A clean run (empty
                // output) and an unavailable tool ("command not found") both
                // leave `results` empty — without this flag we cannot tell them
                // apart and end up reporting "no errors" for code we never
                // actually checked, manufacturing false confidence.
                let anyCheckerExecuted = false;

                const pushScopedResult = (
                    lang: string,
                    scope: string,
                    rawOutput: string,
                    exitCode?: number,
                ) => {
                    const output = rawOutput?.trim();
                    // Tool not present in the sandbox: the check did NOT run.
                    // Match ONLY the shell "command not found" form — a bare
                    // "not found" also shows up in REAL diagnostics ("Module not
                    // found", "Cannot resolve ... not found"); discarding those
                    // both loses the finding and falsely reports no checker ran.
                    if (output && output.includes('command not found')) {
                        return;
                    }
                    // We got here because the compiler/linter actually ran
                    // (it either emitted diagnostics or produced clean output).
                    anyCheckerExecuted = true;

                    // #1940: a checker can run and still fail to check the
                    // project — or check it with a configuration it could not
                    // load. Decided from the RAW output, because both shapes in
                    // the report need the same answer: the filter dropping
                    // every line, and the filter keeping a tsconfig line
                    // because its directory happens to be the target's scope.
                    // See unverified-typecheck.ts.
                    const projectLevelErrors =
                        lang === 'TypeScript' && output
                            ? findProjectLevelTypeScriptErrors(output)
                            : [];

                    // The same answer is needed when the compiler never ran at
                    // all: an unresolvable or crashing `npx tsc` exits non-zero
                    // without printing a single diagnostic, which no error-code
                    // pattern can recognise. The commands keep the compiler's
                    // own status (`| head` would hand back the pager's), so a
                    // non-zero status with no diagnostic about a source file is
                    // this state.
                    const didNotCheck =
                        lang === 'TypeScript' &&
                        (projectLevelErrors.length > 0 ||
                            (typeof exitCode === 'number' &&
                                exitCode !== 0 &&
                                !hasLocatedTypeScriptDiagnostic(output ?? '')));

                    if (didNotCheck) {
                        // Some project-level errors (an unreadable `extends`,
                        // an unknown option) are printed ALONGSIDE real source
                        // diagnostics, so the scoped lines are kept rather than
                        // replaced: dropping them would lose a finding and tell
                        // the agent nothing was checked. The project-level lines
                        // themselves are dropped here, since they are already
                        // named below and are not diagnostics about the file
                        // under review.
                        const scopedDiagnostics = filterDiagnosticsToTarget(
                            output ?? '',
                            target,
                            scope,
                        )
                            .split('\n')
                            .filter(
                                (line) => !isProjectLevelTypeScriptLine(line),
                            )
                            .join('\n')
                            .trim();

                        const reason =
                            projectLevelErrors.length > 0
                                ? `tsc reported project-level errors (${projectLevelErrors.join(', ')})`
                                : `tsc exited with ${exitCode} without reporting a diagnostic about any source file`;

                        results.push(
                            truncateShellOutput(
                                `[${lang} — scope: ${scope}]\n${UNVERIFIED_TYPES_MARKER}\n` +
                                    `${reason}, so the project may not have been built with its intended configuration and a "no diagnostics" answer for ${target} is NOT a pass. ` +
                                    `This is the shape a sandbox produces when the compiler cannot be resolved or the project's dependencies are not installed and its submodules were never fetched. ` +
                                    `Verify manually: read the callee/definition with readFile and confirm the call matches its signature.` +
                                    (scopedDiagnostics
                                        ? `\nOther diagnostics in this run within scope ${scope} (not all of them mention ${target}):\n${scopedDiagnostics}`
                                        : ''),
                            ),
                        );
                        return;
                    }

                    // A clean run with nothing to report.
                    if (!output) {
                        return;
                    }

                    const filteredOutput = filterDiagnosticsToTarget(
                        output,
                        target,
                        scope,
                    );

                    if (filteredOutput) {
                        results.push(
                            truncateShellOutput(
                                `[${lang} — scope: ${scope}]\n${filteredOutput}`,
                            ),
                        );
                        return;
                    }

                    results.push(
                        `[${lang} — scope: ${scope}]\nNo diagnostics matched ${target}; omitted unrelated diagnostics outside this local scope.`,
                    );
                };

                if (fileList.includes('.py')) {
                    const files = await collectTargetFiles(target, '.py', 10);
                    if (files.length > 0) {
                        const quotedFiles = files.map(shellQuote).join(' ');
                        try {
                            const { stdout } = await exec(
                                `python3 -m py_compile ${quotedFiles} 2>&1`,
                            );
                            pushScopedResult('Python', target, stdout);
                        } catch {
                            // py_compile not available, skip
                        }
                        try {
                            const { stdout } = await exec(
                                `mypy ${safeTarget} --no-error-summary --no-color 2>&1 | head -30`,
                            );
                            pushScopedResult('Python', target, stdout);
                        } catch {
                            // mypy not available, skip
                        }
                    }
                }

                if (fileList.includes('.go')) {
                    const scopeDir = target.endsWith('.go')
                        ? path.posix.dirname(target)
                        : target || '.';
                    const packageScope =
                        scopeDir && scopeDir !== '.' ? `./${scopeDir}` : '.';
                    for (const cmd of [
                        `go vet ${shellQuote(packageScope)} 2>&1 | head -30`,
                        `go build -o /dev/null ${shellQuote(packageScope)} 2>&1 | head -30`,
                    ]) {
                        try {
                            const { stdout } = await exec(cmd);
                            pushScopedResult('Go', packageScope, stdout);
                        } catch {
                            // go tool not available, skip
                        }
                    }
                }

                if (fileList.includes('.ts')) {
                    const tsconfig =
                        (await findNearestProjectFile(target, [
                            'tsconfig.json',
                        ])) ||
                        (await findNearestProjectFile(
                            target,
                            [],
                            'tsconfig*.json',
                        ));

                    try {
                        // The output is staged in the sandbox so the command can
                        // keep the compiler's own status (`| head` would hand
                        // back the pager's) without forcing the whole dump
                        // through the sandbox's output channel. truncateShellOutput
                        // caps what the agent sees. Each invocation stages into
                        // its own file: checkTypes runs concurrently inside one
                        // shared sandbox, so a fixed path lets a sibling run
                        // truncate or overwrite the log while `head` reads it,
                        // and this run reports another file's diagnostics.
                        // `rc` is read before the file is removed.
                        //
                        // A per-invocation name also means a run that never
                        // reaches its own `rm` leaves the file behind: e2b kills a
                        // foreground command at COMMAND_LONG_MS (30s) and the
                        // resulting error is swallowed by the catch below, so a
                        // timed-out compile — the very case this staging exists
                        // for — would pile untruncated dumps up in the shared
                        // sandbox instead of overwriting one fixed path. So the
                        // stale ones are swept first, with an age filter no live
                        // run can match (every run is capped well under 2 minutes).
                        // A shell `trap` cannot cover this: the timeout kill is a
                        // hard termination, not a signal the shell handles.
                        const sweepStaleLogs = `find /tmp -maxdepth 1 -name 'tsc.*.log' -mmin +2 -delete 2>/dev/null; `;
                        const { stdout, exitCode } = await exec(
                            tsconfig
                                ? `${sweepStaleLogs}log=$(mktemp /tmp/tsc.XXXXXX.log); npx tsc --noEmit -p ${shellQuote(tsconfig)} > "$log" 2>&1; rc=$?; head -200 "$log"; rm -f "$log"; exit $rc`
                                : `${sweepStaleLogs}log=$(mktemp /tmp/tsc.XXXXXX.log); npx tsc --noEmit --pretty false ${safeTarget} > "$log" 2>&1; rc=$?; head -200 "$log"; rm -f "$log"; exit $rc`,
                        );
                        pushScopedResult(
                            'TypeScript',
                            tsconfig || target,
                            stdout,
                            exitCode,
                        );
                    } catch {
                        // tsc not available, skip
                    }
                }

                if (fileList.includes('.rb')) {
                    const files = await collectTargetFiles(target, '.rb', 10);
                    if (files.length > 0) {
                        try {
                            const { stdout } = await exec(
                                `ruby -c ${files
                                    .map(shellQuote)
                                    .join(
                                        ' ',
                                    )} 2>&1 | grep -v "Syntax OK" | head -20`,
                            );
                            pushScopedResult('Ruby', target, stdout);
                        } catch {
                            // ruby not available, skip
                        }
                    }
                }

                if (fileList.includes('.php')) {
                    const files = await collectTargetFiles(target, '.php', 10);
                    if (files.length > 0) {
                        try {
                            const { stdout } = await exec(
                                `php -l ${files
                                    .map(shellQuote)
                                    .join(
                                        ' ',
                                    )} 2>&1 | grep -v "No syntax errors" | head -20`,
                            );
                            pushScopedResult('PHP', target, stdout);
                        } catch {
                            // php not available, skip
                        }
                    }
                }

                if (fileList.includes('.dart')) {
                    try {
                        const { stdout } = await exec(
                            `dart analyze ${safeTarget} 2>&1 | head -30`,
                        );
                        pushScopedResult('Dart', target, stdout);
                    } catch {
                        // dart not available, skip
                    }
                }

                if (fileList.includes('.rs')) {
                    const cargoToml = await findNearestProjectFile(target, [
                        'Cargo.toml',
                    ]);
                    if (cargoToml) {
                        try {
                            const { stdout } = await exec(
                                `cargo check --manifest-path ${shellQuote(cargoToml)} 2>&1 | head -30`,
                            );
                            pushScopedResult('Rust', cargoToml, stdout);
                        } catch {
                            // cargo not available, skip
                        }
                    }
                }

                if (fileList.includes('.cs')) {
                    const projectFile =
                        (await findNearestProjectFile(
                            target,
                            [],
                            '*.csproj',
                        )) ||
                        (await findNearestProjectFile(target, [], '*.sln'));
                    if (projectFile) {
                        try {
                            const { stdout } = await exec(
                                `dotnet build ${shellQuote(projectFile)} --no-restore 2>&1 | grep -E "error|warning" | head -30`,
                            );
                            pushScopedResult('C#', projectFile, stdout);
                        } catch {
                            // dotnet not available, skip
                        }
                    }
                }

                if (fileList.includes('.java')) {
                    const files = await collectTargetFiles(target, '.java', 5);
                    if (files.length > 0) {
                        try {
                            const { stdout } = await exec(
                                `javac -d /tmp/javaout ${files
                                    .map(shellQuote)
                                    .join(' ')} 2>&1 | head -30`,
                            );
                            pushScopedResult('Java', target, stdout);
                        } catch {
                            // javac not available, skip
                        }
                    }
                }

                if (fileList.includes('.kt')) {
                    const files = await collectTargetFiles(target, '.kt', 5);
                    if (files.length > 0) {
                        try {
                            const { stdout } = await exec(
                                `kotlinc ${files
                                    .map(shellQuote)
                                    .join(
                                        ' ',
                                    )} -d /tmp/kotlinc-out.jar 2>&1 | head -20`,
                            );
                            pushScopedResult('Kotlin', target, stdout);
                        } catch {
                            // kotlinc not available, skip
                        }
                    }
                }

                if (fileList.includes('.swift')) {
                    const files = await collectTargetFiles(target, '.swift', 5);
                    if (files.length > 0) {
                        try {
                            const { stdout } = await exec(
                                `swiftc -typecheck ${files
                                    .map(shellQuote)
                                    .join(' ')} 2>&1 | head -20`,
                            );
                            pushScopedResult('Swift', target, stdout);
                        } catch {
                            // swiftc not available, skip
                        }
                    }
                }

                if (results.length === 0) {
                    if (anyCheckerExecuted) {
                        return 'Ran a build/type check on the changed files — no type errors or linter diagnostics found.';
                    }
                    return (
                        '⚠️ Could NOT run a build/type check here — no compiler/linter for these files is available in the sandbox (missing toolchain or dependencies). ' +
                        'This is NOT a clean result: the code was not verified. Do not assume it compiles or that signatures, argument types, and return types are correct. ' +
                        'Verify manually — read the callee/definition with readFile and confirm the call matches its signature.'
                    );
                }

                return truncateShellOutput(results.join('\n\n'));
            },
        );
    }

    // readReference — cross-repo file reading via GitHub API. Required for
    // kody rules that reference files in other repositories (e.g.
    // `@file:org/design-system/docs/pattern.md`). Sandbox-based `readFile`
    // only sees the current PR's repo, so without this tool the agent has
    // no way to fetch externally-referenced files.
    // What readReference may read: the reviewed repository, its linked ones
    // and the repositories its skills and docs come from.
    const readableReferences = new Set(
        [
            repositoryFullName,
            ...(linkedRepoAccess?.list() ?? []).map((r) => r.repository),
            ...referenceRepositories,
        ]
            .filter((r): r is string => typeof r === 'string' && !!r.trim())
            .map((r) => r.trim().toLowerCase()),
    );
    if (gitHubToken) {
        tools.readReference = mkTool(
            'Read a file from another repository this review links (its linked repositories and the repositories its skills and docs come from). Use this to fetch reference files mentioned in rules (e.g., coding standards, patterns from other repos). Accepts the full "owner/repo" form and an optional branch.',
            {
                type: 'object',
                properties: {
                    repo: {
                        type: 'string',
                        description:
                            'Full repository name (e.g. "my-org/design-system")',
                    },
                    path: {
                        type: 'string',
                        description:
                            'File path within the repository (e.g. "docs/standards.md")',
                    },
                    branch: {
                        type: 'string',
                        description:
                            "Branch name. Omit it to read the repository's default branch (which may be master, develop, ...).",
                    },
                },
                required: ['repo', 'path'],
            },
            async ({ repo, path, branch }: any) => {
                if (!repo || !path) return 'Error: repo and path are required';
                const refused = refuseReadReference(
                    String(repo),
                    String(path),
                    readableReferences,
                );
                if (refused) return refused;
                repo = String(repo).trim();
                // No branch: omit `ref` and GitHub's contents API reads the
                // repository's default branch. Hardcoding `main` 404'd on
                // every read of a repository whose default is master/develop.
                const explicitRef =
                    typeof branch === 'string' && branch.trim()
                        ? branch.trim()
                        : undefined;
                const ref = explicitRef ?? '(default branch)';
                const safePath = encodeURIComponent(path);
                const query = explicitRef
                    ? `?ref=${encodeURIComponent(explicitRef)}`
                    : '';
                try {
                    const response = await fetch(
                        `https://api.github.com/repos/${repo}/contents/${safePath}${query}`,
                        {
                            headers: {
                                Authorization: `Bearer ${gitHubToken}`,
                                Accept: 'application/vnd.github.v3.raw',
                            },
                        },
                    );
                    if (!response.ok) {
                        logger.warn({
                            message: `[READ-REFERENCE] ${repo}#${ref} ${path} → ${response.status} ${response.statusText}`,
                            context: 'agent-tools.readReference',
                        });
                        return describeReadReferenceFailure(
                            repo,
                            path,
                            explicitRef,
                            response.status,
                            response.statusText,
                        );
                    }
                    const content = await response.text();
                    logger.log({
                        message: `[READ-REFERENCE] ${repo}#${ref} ${path} → ok (${content.length} chars)`,
                        context: 'agent-tools.readReference',
                    });
                    if (content.length > MAX_READ_LENGTH) {
                        return (
                            content.substring(0, MAX_READ_LENGTH) +
                            `\n... (truncated — ${content.length} chars total)`
                        );
                    }
                    return content;
                } catch (err) {
                    logger.warn({
                        message: `[READ-REFERENCE] ${repo}#${ref} ${path} → error: ${err instanceof Error ? err.message : String(err)}`,
                        context: 'agent-tools.readReference',
                    });
                    return `Error reading ${path} from ${repo}: ${err instanceof Error ? err.message : String(err)}`;
                }
            },
        );
    }

    // ── Call Graph lookup tool (EXP: stance + graph) ────────────────
    // On-demand caller/callee lookup, backed by the runtime callGraph string
    // (kodus-graph). The STANCE prompt gives the agent a REASON to pull it:
    // proving a change fulfills its intent "everywhere it touches" requires
    // checking callers/implementations. New graph versions render XML; legacy
    // graph context remains supported while older reviews are in flight.
    if (callGraph && callGraph.trim().length > 0) {
        const blocks = callGraph.includes('<ChangedFunction')
            ? parseXmlCallGraph(callGraph)
            : parseLegacyCallGraph(callGraph);
        if (blocks.length > 0) {
            const names = blocks.map((b) => b.header);
            tools.getCallers = mkTool(
                'CROSS-FILE tool: look up who CALLS a changed function and what it CALLS ' +
                    '(callers ← and callees →) from the precomputed AST call graph. ' +
                    'Use this for EVERY changed function to check cross-file impact — ' +
                    'who breaks if the signature/behavior changes, and which dependencies it relies on. ' +
                    'Then readFile each caller to confirm. More precise than grep for caller lookup.',
                {
                    type: 'object',
                    properties: {
                        functionName: {
                            type: 'string',
                            description:
                                'Function or method name to look up (e.g. "get_item_key")',
                        },
                    },
                    required: ['functionName'],
                },
                async (args: any) => {
                    const q = (args?.functionName || '').toString().trim();
                    if (!q) return 'Error: functionName is required';
                    const hits = rankCallGraphMatches(blocks, q);
                    if (hits.length === 0) {
                        return (
                            `No call-graph entry for "${q}". ` +
                            `Changed functions in the graph: ${names.join(', ')}`
                        );
                    }
                    const shown = hits
                        .slice(0, MAX_CALL_GRAPH_MATCHES)
                        .map((b) =>
                            b.lines.length > 0
                                ? `${b.header}\n${b.lines.map((l) => '  ' + l).join('\n')}`
                                : `${b.header}\n  (no callers/callees recorded)`,
                        );
                    const rest = hits.slice(MAX_CALL_GRAPH_MATCHES);
                    if (rest.length > 0) {
                        shown.push(
                            `(+${rest.length} more matches: ${rest.map((b) => b.header).join(', ')}; ask with the name and file as listed, e.g. "${rest[0].header}")`,
                        );
                    }
                    return shown.join('\n\n');
                },
            );
        }
    }

    // ── External documentation lookup (Exa) ─────────────────────────
    if (documentationSearchService) {
        tools.searchDocs = mkTool(
            'VERIFY tool: search EXTERNAL package/library documentation when a finding hinges on framework behavior you cannot verify with grep/readFile (e.g. TypeORM subQuery semantics, React Suspense boundaries, Express middleware ordering). ' +
                'Returns official documentation snippets. ' +
                'Use ONLY when:\n' +
                '  - the suspected bug is about how a third-party API behaves\n' +
                '  - you already grepped/read the local code and the answer requires the library spec\n' +
                'Do NOT use for: project-internal code (use grep), generic concepts (use your training), or cosmetic checks. ' +
                'Each call counts against an external rate limit — be deliberate.',
            {
                type: 'object',
                properties: {
                    packageName: {
                        type: 'string',
                        description:
                            'Package/library name as published (e.g. "express", "react", "@nestjs/common", "typeorm")',
                    },
                    query: {
                        type: 'string',
                        description:
                            'Specific question about the library API (e.g. "subQuery returns only first row in left join", "useEffect cleanup on unmount", "middleware error handling order")',
                    },
                },
                required: ['packageName', 'query'],
            },
            async (args: any) => {
                const packageName = (args?.packageName || '').toString().trim();
                const query = (args?.query || '').toString().trim();
                if (!packageName || !query) {
                    return 'Error: both packageName and query are required.';
                }

                try {
                    // Distinguish "search cannot run" from "no docs exist".
                    // Previously an unconfigured/broken backend produced the
                    // same "No documentation found" as a genuine empty result,
                    // so the agent could not tell "tool unavailable" from "the
                    // library has no docs" and fell back to its prior (#1762).
                    const available =
                        documentationSearchService.isSearchAvailable?.() ??
                        true;
                    if (!available) {
                        return `Documentation search is not available right now (no configured search backend). Do NOT conclude the package has no documentation: this means the tool did not run. If the finding depends on framework documentation, state that verification is unavailable.`;
                    }

                    const planByFile = {
                        agent: { queryTasks: [{ packageName, query }] },
                    };
                    const results =
                        await documentationSearchService.searchByFilePlan(
                            planByFile,
                            documentationSearchOptions,
                        );

                    const docs = results['agent'] || [];
                    if (docs.length === 0) {
                        // A successful Exa search always returns a doc item
                        // (even a 0-result query yields url:"unknown" + a
                        // fallback snippet), so empty docs with a configured
                        // backend means every query failed at runtime (#1762
                        // cause b) — NOT "the library has no docs". Say so,
                        // matching the unconfigured-backend branch above.
                        return `Documentation search ran but returned no documentation for "${packageName}" with query "${query}" (the search backend answered nothing). Do NOT conclude the package has no documentation: this usually means the backend is failing at runtime. If the finding depends on framework documentation, state that verification is unavailable.`;
                    }

                    const formatted = docs
                        .map(
                            (doc) =>
                                `### ${doc.title}\n**URL:** ${doc.url}\n**Query:** ${doc.query}\n\n${doc.snippet}`,
                        )
                        .join('\n\n---\n\n');

                    if (formatted.length > MAX_DOCS_OUTPUT_LENGTH) {
                        return (
                            formatted.substring(0, MAX_DOCS_OUTPUT_LENGTH) +
                            `\n... (truncated — ${formatted.length} chars total across ${docs.length} doc(s))`
                        );
                    }
                    return formatted;
                } catch (err) {
                    return `Documentation search error: ${
                        err instanceof Error ? err.message : String(err)
                    }`;
                }
            },
        );
    }

    guardSecretFiles(tools, repositoryFullName);
    trackToolActivity(tools);

    logger.log({
        message: `[AGENT-TOOLS] registered=${Object.keys(tools).join(',')} gitHubToken=${gitHubToken ? 'yes' : 'no'}`,
        context: 'agent-tools.factory',
    });

    return tools;
}

/**
 * Argument fields that say which call it was, in a few words. Never the
 * agent's search text (pattern, regex, query, functionName): it can quote a
 * secret or code from the diff, and this summary reaches the stall report
 * and the BetterStack alert.
 */
const ACTIVITY_ARG_KEYS = [
    'path',
    'filePath',
    'file',
    'directory',
    'dir',
    'glob',
    'repo',
    'startLine',
    'endLine',
];

/**
 * Every tool call is marked in flight for the job running it, so a stall
 * report names the call that froze the worker (activity-registry.ts).
 * Outermost wrapper: it covers the secret filter and the line cut too.
 */
function trackToolActivity(tools: Record<string, any>): void {
    for (const [name, tool] of Object.entries(tools)) {
        if (!tool || typeof tool.execute !== 'function') continue;
        const execute = tool.execute;
        tool.execute = async (args: any, ...rest: unknown[]) => {
            const summary = ACTIVITY_ARG_KEYS.filter(
                (k) => args?.[k] !== undefined && args?.[k] !== '',
            )
                .map((k) => `${k}=${String(args[k]).slice(0, 120)}`)
                .join(' ');
            const end = beginToolActivity(name, summary);
            try {
                return await execute(args, ...rest);
            } finally {
                end();
            }
        };
    }
}

/**
 * No tool returns the content of a secret file the repository committed
 * (secret-files.ts): it would reach the model provider and the trace. The
 * readers refuse the path, and search output drops the file's lines, on
 * every route a tool takes (linked repositories, sandbox rg, the provider's
 * grep).
 */
function guardSecretFiles(
    tools: Record<string, any>,
    /** The reviewed repository, named in the long-line warning. */
    repositoryFullName?: string,
): void {
    for (const name of ['readFile', 'readReference']) {
        const tool = tools[name];
        if (!tool) continue;
        const execute = tool.execute;
        tool.execute = async (args: any) => {
            const filePath = String(
                args?.path || args?.filePath || args?.file || '',
            );
            return isSecretFilePath(filePath)
                ? secretFileRefusal(filePath)
                : execute(args);
        };
    }
    for (const name of ['grep', 'getCallers']) {
        const tool = tools[name];
        if (!tool) continue;
        const execute = tool.execute;
        tool.execute = async (args: any) => {
            // Every alias grep reads its path from: a search scoped to one
            // file prints its lines without the file name.
            const searchPath = String(
                args?.path || args?.directory || args?.dir || '',
            );
            if (isSecretFilePath(searchPath)) {
                return secretFileRefusal(searchPath);
            }
            const out = await execute(args);
            if (typeof out !== 'string') return out;
            // Secret lines leave first, on the whole line; then no line the
            // agent gets is longer than MAX_TOOL_LINE_CHARS.
            const capped = timeSync(
                'code-review tool output (secret filter, line cut)',
                () => cutLongLines(withoutSecretFileLines(out)),
                () => ({ tool: name, outputChars: out.length }),
            );
            if (capped.cut > 0) {
                // The trace of a search that returned a huge line: which
                // search, so the file behind it can be found.
                logger.warn({
                    message: `[AGENT-TOOLS] ${name} returned ${capped.cut} line(s) longer than ${MAX_TOOL_LINE_CHARS} characters; cut before the agent`,
                    context: 'agent-tools.factory',
                    metadata: {
                        tool: name,
                        // The files behind the long lines, not the
                        // agent's pattern: a pattern can quote a secret or
                        // code from the diff.
                        files: capped.files,
                        path: searchPath.slice(0, 300),
                        glob: args?.glob
                            ? String(args.glob).slice(0, 200)
                            : undefined,
                        // A linked repository when the call named one, else
                        // the reviewed repository.
                        repository: String(
                            args?.repo || repositoryFullName || '',
                        ).slice(0, 200),
                        outputChars: out.length,
                        longestLine: capped.longest,
                        linesCut: capped.cut,
                    },
                });
            }
            return capped.text;
        };
    }
}
