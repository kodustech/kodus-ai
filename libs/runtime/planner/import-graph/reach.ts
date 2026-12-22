import { posix } from 'path';
import ts from 'typescript';

import { READ_MANY_MAX, type RepoReader } from '../repo-reader';
import { type EntryCandidate, ENTRY_FINDER_LIMITS, findEntries } from './entry-finder';
import { type DiBinding, diKeyParts, nestDiOf } from './nest-di';
import { aliasesOf, isWorkspaceDir, packageOf, parseJsonc, workspaceGlobsOf, type PathAliases, type ResolveContext, resolveSpecifier, type WorkspacePackage } from './resolve';
import { routesOf } from './routes';
import { scriptOf, vueRouterRoutes } from './vue';

// Reverse reachability over a static JS/TS import graph (docs §9.8): a
// changed file with no route of its own maps to the routes of the files that
// import it, directly or through other files. The graph is read through the
// planner's RepoReader (the Git API in production) at one commit, and only
// in part: files are read nearest the changed files first, to a fixed number
// of reads, of reader calls, of bytes scanned and a fixed time, and what was
// read is kept per commit for the next round. A reader that reads many files
// in one call (readMany) is asked for a whole batch at once, so a cold plan
// costs a few dozen calls to the Git platform instead of one a file (the
// installation's rate limit is shared with Kody's code review). Imports are
// listed by TypeScript's pre-processor (a scanner, not a compiler), yielding
// to the event loop between files; nothing of the repository is executed.

export const IMPORT_GRAPH_LIMITS = {
    /**
     * Code files one call reads (the changed files at the head not counted), by
     * default; a caller may give another budget (ImportGraphBudget). 400 reads
     * found an HTTP route for 17/61 diffs of the corpus, 2,000 for 30/61; the
     * wall-clock cap below bounds the call whatever the budget. 1,000 ran out
     * on most rounds of a large monorepo, before a route of the changed files
     * was found, and the planner then declined them.
     */
    reads: 2_000,
    /**
     * Reads, past `reads`, the entry finder spends looking above the routes it found (the app that mounts
     * them, the Firebase export and the index that names it): the files nearest those routes.
     */
    entryReads: 160,
    /** The most reads a caller's budget may ask for. */
    maxReads: 5_000,
    /**
     * The read budget once the base reader has read files one platform call each (RepoReader.singleReads: a Git
     * platform with no batch read, where every read is a REST call against the installation's rate limit, shared with
     * the code review): the budget before 2,000, whatever the caller gave, once most of what it read was single calls.
     */
    singleCallReads: 1_000,
    /** tsconfig/jsconfig/package.json files read to resolve aliases and workspace packages. */
    configReads: 60,
    /**
     * Bytes of one file. A service or helper module of a large app often passes 128 KB and puts its export at the end
     * (an object of all its functions): cut there, nothing it exports is seen and every route through it reads as not
     * calling the change. 384 KB keeps those whole; a longer file is still cut, and the finder reads a cut file as unknown.
     */
    fileBytes: 384 * 1024,
    parallel: 8,
    /** Import hops from a changed file to a file with routes. */
    depth: 6,
    /** Files the reverse walk visits from one changed file. */
    nodes: 3_000,
    /**
     * Imports past which a route file reached through two or more hops is an
     * app root (a server that imports every module), whose routes say nothing
     * about the changed file.
     */
    hubImports: 25,
    /** Routes kept per changed file, nearest first. */
    routesPerFile: 8,
    /** Paths of the tree considered. */
    treePaths: 100_000,
    /** Directories listed when the reader has no whole-tree call. */
    listDirs: 400,
    /** Imports kept per file. */
    importsPerFile: 400,
    /** Files read between two re-rankings of what to read next: one readMany call (READ_MANY_MAX). */
    batch: 50,
    /**
     * Time one call spends reading before it answers with what it read. A batched Git API read takes about 1.7 s per 50
     * files: a monorepo where the page that renders a shared component sits in another workspace (a component of
     * packages/ rendered by an app's file-routed page, 3 hops) needed 800 reads, about 42 s; 15 s stopped at 350 reads with
     * no route and the planner gave up on the file. 1,000 reads of a large monorepo took 40-60 s, so 2,000 need about
     * 100 s. One deadline holds for every reading phase of a call (the tree, the walk, the reads above the routes:
     * ReachSource.deadline), and the entry finder's own 15 s follow: about 115 s of the plan round's 4 minutes
     * (TEST_PLANNER_TIMEOUT_MS), leaving the model more than half.
     */
    millis: 100_000,
    /**
     * Reader calls one call makes (tree, listings, reads, batch reads), by
     * default; a caller may give another bound (ImportGraphBudget). With a
     * reader that reads many files at once, the default read budget takes
     * about 30 calls; a reader of one file a call reaches this bound first.
     */
    calls: 300,
    /** The most calls a caller's bound may ask for. */
    maxCalls: 10_000,
    /** Bytes of file text scanned (imports and routes) in one call: past it no file is read. */
    scanBytes: 32 * 1024 * 1024,
    /** Bytes scanned between two yields to the event loop (TypeScript's pre-processor reads about 70 MB/s). */
    yieldBytes: 256 * 1024,
    /** Commits kept in a cache. */
    cacheCommits: 4,
} as const;

export interface ReachedRoute {
    /** `METHOD /path`, as the file declares it (before any mount prefix). */
    route: string;
    /** The file that declares the route. */
    file: string;
    /** Imports between the changed file and that file; 0 when the changed file declares the route itself. */
    hops: number;
}

interface GraphNode {
    imports: string[];
    routes: string[];
    /** Routes of a route table (vue-router) by the file each one renders: a changed file reaches only the route of the page that imports it. */
    routesVia?: Record<string, string[]>;
    /** The file declares a Firebase `onRequest` function. */
    http?: true;
    /** Nest bindings the file declares (a module's providers): a token served by an implementation (nest-di.ts). */
    binds?: DiBinding[];
    /** Nest tokens the file's classes are given (`@Inject(T)`, constructor parameter types), as `<file>#<name>`. */
    injects?: string[];
    /** A Nest `@Module`: it wires providers and runs none of their code, so it is no way up from a file it imports. */
    module?: true;
}

const HTTP_FUNCTION = /\bonRequest\s*\(|\.https\.onRequest\b/;
const NEST_MODULE = /@Module\s{0,4}\(/;

interface CommitGraph {
    paths: string[];
    files: Set<string>;
    ctx: ResolveContext;
    /** Files read at this commit; null when the read gave nothing. */
    nodes: Map<string, GraphNode | null>;
    /**
     * The deadline passed, a listing or config read failed, or the calls ran out while the tree and the configs were read:
     * the tree may be partial and the aliases and workspace packages missing, so the graph serves the call that built it
     * and is never kept for another.
     */
    cut?: true;
}

/** What the planner kept of the commits it read, by a key that names one commit of one repository. */
export class ImportGraphCache {
    private readonly commits = new Map<string, Promise<CommitGraph | undefined>>();
    get(key: string) {
        const hit = this.commits.get(key);
        if (hit !== undefined) {
            this.commits.delete(key);
            this.commits.set(key, hit);
        }
        return hit;
    }
    set(key: string, value: Promise<CommitGraph | undefined>) {
        this.commits.set(key, value);
        while (this.commits.size > IMPORT_GRAPH_LIMITS.cacheCommits) this.commits.delete(this.commits.keys().next().value as string);
    }
    delete(key: string) {
        this.commits.delete(key);
    }
}

const sharedCache = new ImportGraphCache();

/** What one call may spend reading; absent fields are IMPORT_GRAPH_LIMITS'. The 60 s wall-clock cap is not a budget field. */
export interface ImportGraphBudget {
    /** Code files read, 1 to IMPORT_GRAPH_LIMITS.maxReads. */
    reads?: number;
    /** Reader calls, 1 to IMPORT_GRAPH_LIMITS.maxCalls. */
    calls?: number;
}

/** The reads a call may make: the caller's budget when it is a positive integer, capped; the default otherwise. */
export function importGraphReadsOf(budget: ImportGraphBudget | undefined): number {
    const reads = budget?.reads;
    if (reads === undefined || !Number.isInteger(reads) || reads < 1) return IMPORT_GRAPH_LIMITS.reads;
    return Math.min(reads, IMPORT_GRAPH_LIMITS.maxReads);
}

/** The reader calls a call may make: the caller's bound when it is a positive integer, capped; the default otherwise. */
export function importGraphCallsOf(budget: ImportGraphBudget | undefined): number {
    const calls = budget?.calls;
    if (calls === undefined || !Number.isInteger(calls) || calls < 1) return IMPORT_GRAPH_LIMITS.calls;
    return Math.min(calls, IMPORT_GRAPH_LIMITS.maxCalls);
}

/**
 * File texts one Run already read at one commit, answered with no reader call (planner `run-file-texts.ts`). A text it
 * answers costs the call neither a reader call nor a read, as a node of a warm commit graph costs neither: only what
 * goes to the reader counts.
 */
export interface FileTexts {
    get(path: string): string | null | undefined;
    keep(path: string, text: string | null): void;
}

/** What one call has spent: reader calls, files asked of the reader, bytes scanned, and when the scan last gave the event loop a turn. */
class Spend {
    calls = 0;
    /** Files asked of the reader (a text a FileTexts answered is not one). */
    fetched = 0;
    /** Files whose read failed (a failed readMany counts each file it asked): they read as none, and the round's log says how many. */
    failed = 0;
    /** A listing or a config read failed, or found no call left: the graph built from it may lack files or aliases. */
    lost = false;
    scanned = 0;
    private sinceYield = 0;
    constructor(readonly maxCalls: number) {}
    get callsLeft() {
        return Math.max(0, this.maxCalls - this.calls);
    }
    get scanLeft() {
        return IMPORT_GRAPH_LIMITS.scanBytes - this.scanned;
    }
    /** Counts the bytes scanned, and yields once enough were scanned since the last yield. */
    async scan(bytes: number) {
        this.scanned += bytes;
        this.sinceYield += bytes;
        if (this.sinceYield < IMPORT_GRAPH_LIMITS.yieldBytes) return;
        this.sinceYield = 0;
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
}

/**
 * The text of each path: what `known` holds first, with no call; the rest
 * through one readMany call per READ_MANY_MAX paths when the reader has one,
 * else one read a path, IMPORT_GRAPH_LIMITS.parallel at a time; never more
 * calls than `spend` has left (the paths past it are not in the answer). A
 * failed call reads its paths as none, is not kept in `known`, and is counted
 * in `spend.failed` (GraphOutcome `readFailures`).
 */
async function readAll(reader: RepoReader, paths: readonly string[], spend: Spend, known?: FileTexts): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    const max = IMPORT_GRAPH_LIMITS.fileBytes;
    const asked: string[] = [];
    for (const p of paths) {
        const hit = known?.get(p);
        if (hit !== undefined) out.set(p, hit);
        else asked.push(p);
    }
    if (reader.readMany) {
        for (let i = 0; i < asked.length && spend.callsLeft > 0; i += READ_MANY_MAX) {
            const chunk = asked.slice(i, i + READ_MANY_MAX);
            spend.calls++;
            spend.fetched += chunk.length;
            const got = await reader.readMany([...chunk], max).catch(() => ((spend.failed += chunk.length), new Map<string, string | null>()));
            for (const p of chunk) {
                out.set(p, got.get(p) ?? null);
                // A path left out of the answer (or a failed call) is asked again next time.
                if (got.has(p)) known?.keep(p, got.get(p)!);
            }
        }
        return out;
    }
    const allowed = asked.slice(0, spend.callsLeft);
    for (let i = 0; i < allowed.length; i += IMPORT_GRAPH_LIMITS.parallel) {
        const chunk = allowed.slice(i, i + IMPORT_GRAPH_LIMITS.parallel);
        spend.calls += chunk.length;
        spend.fetched += chunk.length;
        const texts = await Promise.all(
            chunk.map((p) =>
                reader.read(p, max).then(
                    (t) => (known?.keep(p, t), t),
                    () => (spend.failed++, null),
                ),
            ),
        );
        chunk.forEach((p, k) => out.set(p, texts[k]));
    }
    return out;
}

const CODE_FILE = /\.([cm]?[jt]sx?|vue)$/;
const SKIPPED_DIR = /(^|\/)(node_modules|vendor|dist|build|out|\.next|\.nuxt|\.turbo|\.git|coverage|storybook-static)\//;
/** Tests, stories and mocks import what they check; they are not a way in from outside. */
const NOT_A_WAY_IN = /\.(spec|test|stories|story|e2e|cy)\.[cm]?[jt]sx?$|(^|\/)(__tests__|__mocks__|__fixtures__|test|tests|e2e|cypress|playwright|fixtures|mocks?)\//;
const CONFIG_FILE = /(^|\/)(tsconfig[^/]*\.json|jsconfig\.json|package\.json)$|^pnpm-workspace\.yaml$/;
/** Workspace manifests read ahead of the other configs, so a large monorepo's packages are not crowded out by its tsconfigs. */
const WORKSPACE_MANIFEST_READS = 40;
const ROUTE_LIKE = /(controller|resolver|routes?|router|handler|server|app|main|api|endpoints?|page|layout)\.([cm]?[jt]sx?|vue)$|(^|\/)(app|pages|routes|api)\//i;

const isGraphFile = (p: string) => CODE_FILE.test(p) && !p.endsWith('.d.ts') && !SKIPPED_DIR.test(p) && !NOT_A_WAY_IN.test(p);
const dirOf = (p: string) => {
    const d = posix.dirname(p);
    return d === '.' ? '' : d;
};

const NAMESPACE_REEXPORT = /\bexport\s{1,4}\*\s{1,4}as\s{1,4}[\w$]{1,100}\s{1,4}from\s{1,4}(['"])([^'"\n]{1,300})\1/g;

/** The import specifiers of a JS/TS file: ES imports and re-exports, require, dynamic import. */
function importsOf(text: string): string[] {
    try {
        const found = ts.preProcessFile(text, true, true).importedFiles.map((f) => f.fileName);
        // The pre-processor does not list `export * as ns from '...'`.
        if (text.includes('export *')) for (const m of text.matchAll(NAMESPACE_REEXPORT)) found.push(m[2]);
        return found.slice(0, IMPORT_GRAPH_LIMITS.importsPerFile);
    } catch {
        // A file the scanner cannot read has no imports: the graph only loses an edge.
        return [];
    }
}

/**
 * Every path of the tree: the reader's whole-tree call, else listings breadth
 * first from the changed files' directories and the root, a level at a time
 * and in parallel, to a bound of directories and the call's deadline.
 */
async function treeOf(reader: RepoReader, changed: string[], deadline: number, spend: Spend): Promise<string[]> {
    if (reader.paths) {
        try {
            spend.calls++;
            return (await reader.paths()).slice(0, IMPORT_GRAPH_LIMITS.treePaths);
        } catch {
            // Fall through to listings, which throw when none of them answers.
        }
    }
    const out: string[] = [];
    const seen = new Set<string>();
    let level = [...new Set(['', ...changed.map(dirOf)])];
    let listed = 0;
    let failures = 0;
    while (level.length && listed < IMPORT_GRAPH_LIMITS.listDirs && Date.now() < deadline && spend.callsLeft > 0) {
        const next: string[] = [];
        const todo = level.filter((d) => !seen.has(d)).slice(0, IMPORT_GRAPH_LIMITS.listDirs - listed);
        for (let i = 0; i < todo.length && Date.now() < deadline && spend.callsLeft > 0; i += IMPORT_GRAPH_LIMITS.parallel) {
            const chunk = todo.slice(i, i + Math.min(IMPORT_GRAPH_LIMITS.parallel, spend.callsLeft));
            chunk.forEach((d) => seen.add(d));
            listed += chunk.length;
            spend.calls += chunk.length;
            const listings = await Promise.all(chunk.map((d) => reader.list(d).catch(() => (failures++, (spend.lost = true), [] as string[]))));
            chunk.forEach((dir, k) => {
                for (const e of listings[k]) {
                    const full = dir ? `${dir}/${e}` : e;
                    if (e.endsWith('/')) {
                        const d = full.replace(/\/+$/, '');
                        if (!SKIPPED_DIR.test(`${d}/`) && !seen.has(d)) next.push(d);
                    } else if (out.length < IMPORT_GRAPH_LIMITS.treePaths) out.push(full);
                }
            });
        }
        level = next;
    }
    // Nothing listed and every listing failed: the reader cannot list this tree.
    if (!out.length && failures) throw new Error('the tree could not be listed');
    return out;
}

async function contextOf(reader: RepoReader, paths: string[], files: Set<string>, spend: Spend, deadline: number, changed: readonly string[] = [], known?: FileTexts): Promise<ResolveContext> {
    // Past the call's deadline no config is read: an unread config resolves no alias, as an unreadable one.
    const late = () => Date.now() > deadline;
    const found = paths.filter((p) => CONFIG_FILE.test(p) && !SKIPPED_DIR.test(p)).sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
    // The declaration of the workspaces (root package.json, pnpm-workspace.yaml) is read first: it says which manifests are packages.
    // A reader of many files at once gets the first configs in one call (the root ones sort first); a config one of them
    // extends is read on its own.
    const prefetched = reader.readMany && !late() ? await readAll(reader, found.slice(0, IMPORT_GRAPH_LIMITS.configReads), spend, known) : new Map<string, string | null>();
    const readFirst = async (p: string) => {
        if (prefetched.has(p)) return prefetched.get(p)!;
        if (!found.includes(p) || spend.callsLeft <= 0 || late()) return null;
        spend.calls++;
        const t = await reader.read(p, IMPORT_GRAPH_LIMITS.fileBytes).catch(() => ((spend.lost = true), null));
        prefetched.set(p, t);
        return t;
    };
    const rootManifest = await readFirst('package.json');
    const pnpmYaml = await readFirst('pnpm-workspace.yaml');
    const globs = workspaceGlobsOf(rootManifest, pnpmYaml);
    const isWorkspaceManifest = (p: string) => p.endsWith('package.json') && p !== 'package.json' && isWorkspaceDir(dirOf(p), globs);
    // The packages the changed files sit in come first: the files that import a changed one name its package, and a monorepo
    // with more workspaces than the bound would otherwise leave it out (alphabetical order put dozens of apps ahead of it).
    const holdsChange = (p: string) => {
        const d = dirOf(p);
        return changed.some((c) => d === '' || c.startsWith(`${d}/`));
    };
    const manifests = globs.length ? found.filter(isWorkspaceManifest) : [];
    const workspaceFirst = [...manifests.filter(holdsChange), ...manifests.filter((p) => !holdsChange(p))].slice(0, WORKSPACE_MANIFEST_READS);
    if (reader.readMany) {
        const missing = workspaceFirst.filter((p) => !prefetched.has(p));
        if (missing.length && !late()) for (const [p, t] of await readAll(reader, missing, spend, known)) prefetched.set(p, t);
    }
    const first = new Set(workspaceFirst);
    const configs = [...workspaceFirst, ...found.filter((p) => !first.has(p) && p !== 'pnpm-workspace.yaml')];
    const texts = new Map<string, string | null>();
    const read = async (p: string) => {
        if (texts.has(p)) return texts.get(p)!;
        if (texts.size >= IMPORT_GRAPH_LIMITS.configReads) return null;
        texts.set(p, null);
        // An unreadable config resolves no alias: imports through it stay unresolved, never invented.
        const t = prefetched.has(p) ? prefetched.get(p)! : spend.callsLeft > 0 && !late() ? (spend.calls++, await reader.read(p, IMPORT_GRAPH_LIMITS.fileBytes).catch(() => ((spend.lost = true), null))) : null;
        texts.set(p, t);
        return t;
    };
    const aliases: PathAliases[] = [];
    const packages: WorkspacePackage[] = [];
    for (const p of configs) {
        if (texts.size >= IMPORT_GRAPH_LIMITS.configReads) break;
        if (p.endsWith('package.json')) {
            const text = await read(p);
            const pkg = text === null ? undefined : packageOf(p, text);
            if (pkg) packages.push(pkg);
        } else {
            const a = await aliasesOf(p, read);
            if (a) aliases.push(a);
        }
    }
    return { files, aliases, packages };
}

async function commitGraph(reader: RepoReader, changed: string[], spend: Spend, deadline: number, known?: FileTexts): Promise<CommitGraph | undefined> {
    const paths = await treeOf(reader, changed, deadline, spend);
    if (!paths.length) return undefined;
    const files = new Set(paths);
    const failedBefore = spend.failed;
    const ctx = await contextOf(reader, paths, files, spend, deadline, changed, known);
    // Cut: the deadline passed, a listing or config read failed (a 429 or 5xx), or the calls ran out while the tree and
    // configs were read. Such a graph may lack aliases or packages, so it serves this call only and is built again next.
    const cut = Date.now() >= deadline || spend.lost || spend.failed > failedBefore || spend.callsLeft <= 0;
    return { paths, files, ctx, nodes: new Map(), ...(cut ? { cut: true as const } : {}) };
}

/** The node of a file read, scanned for imports and routes; the scan's bytes are counted, and the event loop gets a turn between files. */
async function scannedNodeOf(path: string, text: string | null, g: CommitGraph, spend: Spend): Promise<GraphNode | null> {
    const node = nodeOf(path, text, g);
    await spend.scan(text?.length ?? 0);
    return node;
}

function nodeOf(path: string, text: string | null, g: CommitGraph): GraphNode | null {
    if (text === null) return null;
    const script = scriptOf(path, text);
    const imports = importsOf(script)
        .map((s) => resolveSpecifier(s, path, g.ctx))
        .filter((f): f is string => f !== undefined && f !== path);
    const di = nestDiOf(path, script, (s) => resolveSpecifier(s, path, g.ctx));
    const routesVia: Record<string, string[]> = {};
    for (const [spec, routes] of vueRouterRoutes(path, text) ?? []) {
        const file = resolveSpecifier(spec, path, g.ctx);
        if (file && file !== path) routesVia[file] = [...new Set([...(routesVia[file] ?? []), ...routes])];
    }
    return {
        imports: [...new Set(imports)],
        routes: routesOf(path, script, g.files),
        ...(Object.keys(routesVia).length ? { routesVia } : {}),
        ...(HTTP_FUNCTION.test(script) ? { http: true as const } : {}),
        ...di,
        ...(NEST_MODULE.test(script) ? { module: true as const } : {}),
    };
}

/** Directory distance: steps up from one directory to their common ancestor, then down to the other. */
function distance(a: string[], b: string[]): number {
    let common = 0;
    while (common < a.length && common < b.length && a[common] === b[common]) common++;
    return a.length - common + (b.length - common);
}

/** The implementations each Nest token is bound to, among the nodes known: `<file>#<name>` of the token to the file and name of each class that serves it. */
function bindingsOf(nodes: Map<string, GraphNode | null>): Map<string, { file: string; name: string }[]> {
    const out = new Map<string, { file: string; name: string }[]>();
    for (const node of nodes.values()) {
        for (const b of node?.binds ?? []) {
            const impl = diKeyParts(b.impl);
            const list = out.get(b.token) ?? [];
            if (!list.some((x) => x.file === impl.file && x.name === impl.name)) list.push(impl);
            out.set(b.token, list);
        }
    }
    return out;
}

/**
 * Importers of each file, among the nodes known. A file that injects a Nest
 * token counts as an importer of each implementation a module binds to it: the
 * consumer imports only the token's contract file, yet its code runs the
 * implementation's. A Nest module counts as no importer: it only wires what it
 * imports, and the walk up the module tree reached routes that never run the
 * file (an app module, a barrel that re-exports a module).
 */
function reverseEdges(nodes: Map<string, GraphNode | null>): Map<string, string[]> {
    const rev = new Map<string, string[]>();
    const add = (to: string, from: string) => {
        const list = rev.get(to);
        if (list) list.push(from);
        else rev.set(to, [from]);
    };
    const bound = bindingsOf(nodes);
    for (const [from, node] of nodes) {
        if (!node || !isGraphFile(from) || node.module) continue;
        for (const to of node.imports) add(to, from);
        if (!node.injects || !bound.size) continue;
        const served = new Set<string>();
        for (const token of node.injects) for (const impl of bound.get(token) ?? []) served.add(impl.file);
        for (const to of served) if (to !== from && !node.imports.includes(to)) add(to, from);
    }
    return rev;
}

/** Breadth first from `start` over importers, stopping at files that declare routes; the routes found, nearest first. */
function walk(start: string, nodes: Map<string, GraphNode | null>, rev: Map<string, string[]>): { routes: ReachedRoute[]; reached: string[] } {
    const own = nodes.get(start)?.routes ?? [];
    if (own.length) return { routes: own.map((route) => ({ route, file: start, hops: 0 })), reached: [] };
    const routes: ReachedRoute[] = [];
    const seen = new Set([start]);
    let frontier = [start];
    for (let hops = 1; hops <= IMPORT_GRAPH_LIMITS.depth && frontier.length && seen.size < IMPORT_GRAPH_LIMITS.nodes; hops++) {
        const next: string[] = [];
        for (const f of frontier) {
            for (const importer of (rev.get(f) ?? []).sort()) {
                // A route table names the route of the page `f` itself: that route, never the table's others.
                const via = nodes.get(importer)?.routesVia?.[f];
                if (via) {
                    for (const route of via) if (!routes.some((r) => r.route === route && r.file === importer)) routes.push({ route, file: importer, hops });
                    seen.add(importer);
                    continue;
                }
                if (seen.has(importer) || seen.size >= IMPORT_GRAPH_LIMITS.nodes) continue;
                seen.add(importer);
                const node = nodes.get(importer);
                const declared = node?.routes ?? [];
                if (declared.length && hops > 1 && node!.imports.length >= IMPORT_GRAPH_LIMITS.hubImports) continue;
                if (declared.length) declared.forEach((route) => routes.push({ route, file: importer, hops }));
                else next.push(importer);
            }
        }
        frontier = next;
    }
    return { routes, reached: [...seen] };
}

/**
 * The routes that reach each of `targets` (default: the changed files) through
 * the files that import it, nearest first; a target with no route found is
 * left out, so an empty answer changes nothing in the plan. Changed files are
 * read at `head` when given (a changed file may add the import), the rest at
 * `base`. Never throws: a tree it cannot list answers {}.
 */
export async function routesReaching(
    source: ReachSource,
    changedPaths: readonly string[],
    targets: readonly string[] = changedPaths,
): Promise<Record<string, ReachedRoute[]>> {
    return (await reachGraph(withDeadline(source), changedPaths, targets))?.routes ?? {};
}

/**
 * Where a call reads: the readers at the base and head; the commit cache key (one commit of one repository of one
 * organization) and cache (the process-wide one by default); the texts the Run already read at each side (`texts`, never
 * counted against the budget); a stop signal; the budget.
 */
type ReachSource = {
    base: RepoReader;
    head?: RepoReader;
    cacheKey?: string;
    cache?: ImportGraphCache;
    texts?: { base: FileTexts; head: FileTexts };
    signal?: AbortSignal;
    budget?: ImportGraphBudget;
    /**
     * When the whole call stops reading (epoch ms): one deadline for every phase (tree, walk, the reads above the
     * routes), so the call never spends more than IMPORT_GRAPH_LIMITS.millis reading whatever phase it is in.
     */
    deadline?: number;
};

/** A source whose reading deadline is set. */
type TimedSource = ReachSource & { deadline: number };

/** The source with its one reading deadline, set at the first phase that runs. */
const withDeadline = <T extends { deadline?: number }>(source: T): T & { deadline: number } => ({ ...source, deadline: source.deadline ?? Date.now() + IMPORT_GRAPH_LIMITS.millis });

/** The routes reaching each target, and the graph they were found in (for the entry finder). */
async function reachGraph(source: TimedSource, changedPaths: readonly string[], targets: readonly string[]): Promise<Reached | undefined> {
    const wanted = targets.filter(isGraphFile);
    if (!wanted.length) return undefined;
    try {
        const cache = source.cache ?? sharedCache;
        const spend = new Spend(importGraphCallsOf(source.budget));
        let pending = source.cacheKey ? cache.get(source.cacheKey) : undefined;
        if (pending === undefined) {
            pending = commitGraph(source.base, [...changedPaths], spend, source.deadline, source.texts?.base);
            if (source.cacheKey) cache.set(source.cacheKey, pending);
        }
        // No graph adds no route, so the plan is unchanged and the file stays unmapped (never settled).
        const g = await pending.catch(() => undefined);
        // No graph, or a cut one (deadline, failed read, calls out), is not kept: the next round builds it again.
        if ((!g || g.cut) && source.cacheKey) cache.delete(source.cacheKey);
        if (!g) return undefined;
        return await reach(source, g, changedPaths, wanted, spend);
    } catch {
        // Same fail-safe as an unlistable tree: nothing found leaves the prompt and the unmapped files as they were.
        return undefined;
    }
}

interface Reached {
    routes: Record<string, ReachedRoute[]>;
    nodes: Map<string, GraphNode | null>;
    view: CommitGraph;
    /** Changed files as the head has them. */
    changedTexts: Map<string, string | null>;
    spend: Spend;
    graph: GraphOutcome;
}

/**
 * Why the reverse walk stopped reading, and what it spent: every target reached a route (`routes`), the time cap
 * (`time`), the read budget (`reads`), the call bound (`calls`), the byte bound (`scan`), nothing left to read
 * (`exhausted`), or no graph at all (`no_graph`: no tree, no JS/TS target). Logged with the planner round, so an
 * empty answer says which bound cut it short.
 */
export interface GraphOutcome {
    stopped: 'routes' | 'time' | 'reads' | 'calls' | 'scan' | 'exhausted' | 'no_graph';
    /** Files the walk read past the changed ones. */
    reads: number;
    /** Reader calls the whole call made (tree, configs, reads). */
    calls: number;
    /** Files whose read failed and so read as none (an edge the graph lost); absent when none failed. */
    readFailures?: number;
}

/** The stops where the walk ran out of a budget before the routes or the end of the repository: what it did not read could still reach a route. */
export const GRAPH_BUDGET_STOPS: ReadonlySet<GraphOutcome['stopped']> = new Set<GraphOutcome['stopped']>(['reads', 'time', 'calls', 'scan']);

/**
 * The HTTP entry points that reach each changed target: the routes of the
 * import graph (`routes`, as `routesReaching` answers them) and, per target,
 * the candidates of the entry finder (entry-finder.ts): the route whose handler
 * calls the changed function first, with the mount prefixes and the Firebase
 * function URL when one serves it. `changedLines` are the new-side lines the
 * diff touches in each changed file. Never throws.
 */
export async function entriesReaching(
    source: ReachSource,
    changedPaths: readonly string[],
    targets: readonly string[],
    changedLines: (path: string) => readonly number[] = () => [],
): Promise<{ routes: Record<string, ReachedRoute[]>; entries: Record<string, EntryCandidate[]>; graph: GraphOutcome }> {
    const timed = withDeadline(source);
    const reached = await reachGraph(timed, changedPaths, targets);
    if (!reached) return { routes: {}, entries: {}, graph: { stopped: 'no_graph', reads: 0, calls: 0 } };
    const entries: Record<string, EntryCandidate[]> = {};
    const routes: Record<string, ReachedRoute[]> = { ...reached.routes };
    try {
        const { nodes, view, changedTexts, spend } = reached;
        const started = Date.now();
        await readAbove(timed, reached, Object.values(reached.routes).flat().map((r) => r.file), IMPORT_GRAPH_LIMITS.entryReads);
        const rev = reverseEdges(nodes);
        const bindings = bindingsOf(nodes);
        const read = async (paths: string[]) => {
            const out = new Map<string, string | null>();
            const base = paths.filter((p) => !changedTexts.has(p));
            for (const p of paths) if (changedTexts.has(p)) out.set(p, changedTexts.get(p)!);
            if (base.length) for (const [p, t] of await readAll(source.base, base, spend, source.texts?.base)) out.set(p, t);
            return out;
        };
        const firebaserc = (await readAll(source.base, ['.firebaserc'], spend, source.texts?.base)).get('.firebaserc') ?? null;
        const project = projectOf(firebaserc);
        for (const t of targets.filter(isGraphFile)) {
            const text = changedTexts.get(t);
            const found = await findEntries({
                target: t,
                ...(text ? { head: { text, lines: changedLines(t) } } : {}),
                nodes,
                rev,
                hubImports: IMPORT_GRAPH_LIMITS.hubImports,
                depth: IMPORT_GRAPH_LIMITS.depth,
                nodesLimit: IMPORT_GRAPH_LIMITS.nodes,
                read,
                resolve: (spec, from) => resolveSpecifier(spec, from, view.ctx),
                bindings,
                ...(project ? { project } : {}),
                outOfTime: () => source.signal?.aborted === true || Date.now() - started > 3 * ENTRY_FINDER_LIMITS.millis,
            });
            if (found.length) entries[t] = found;
        }
        // The graph's file-level routes follow the finder: a route file whose handler calls the changed function first, one that only imports the file last.
        for (const [t, list] of Object.entries(entries)) {
            const best = (file: string) => {
                const calls = list.filter((e) => e.file === file).map((e) => e.calls);
                return calls.includes('yes') ? 0 : calls.length && calls.every((c) => c === 'no') ? 2 : 1;
            };
            if (reached.routes[t]) routes[t] = [...reached.routes[t]].sort((a, b) => best(a.file) - best(b.file));
        }
    } catch {
        // The entry finder only adds to the graph's routes: nothing found changes nothing.
    }
    const failed = reached.spend.failed;
    return { routes, entries, graph: { ...reached.graph, calls: reached.spend.calls, ...(failed ? { readFailures: failed } : {}) } };
}

/**
 * Reads the unread files nearest the route files found (and what imports them), a batch at a time, up to
 * `reads` files: the app that mounts a router and the index that exports a function live near it and are
 * never read when the routes alone settle the plan.
 */
async function readAbove(source: TimedSource, r: Reached, routeFiles: string[], reads: number): Promise<void> {
    const { nodes, view: g, spend } = r;
    const near = [...new Set(routeFiles)];
    if (!near.length) return;
    const unread = () => g.paths.filter((p) => isGraphFile(p) && !nodes.has(p));
    const dirSegs = new Map<string, string[]>();
    const segsOf = (d: string) => dirSegs.get(d) ?? (dirSegs.set(d, d ? d.split('/') : []), dirSegs.get(d)!);
    let done = 0;
    while (done < reads && Date.now() < source.deadline && source.signal?.aborted !== true && spend.callsLeft > 0 && spend.scanLeft > 0) {
        const rest = unread();
        if (!rest.length) return;
        // Files above a route: the importers known so far of every file the routes sit in, up to a few hops.
        const rev = reverseEdges(nodes);
        const above = new Set(near);
        let frontier = near;
        for (let hop = 0; hop < IMPORT_GRAPH_LIMITS.depth && frontier.length && above.size < IMPORT_GRAPH_LIMITS.nodes; hop++) {
            frontier = frontier.flatMap((f) => rev.get(f) ?? []).filter((f) => !above.has(f));
            frontier.forEach((f) => above.add(f));
        }
        const targetDirs = [...new Set([...above].map(dirOf))].slice(0, 200).map(segsOf);
        const score = new Map<string, number>();
        for (const d of new Set(rest.map(dirOf))) score.set(d, Math.min(...targetDirs.map((t) => distance(segsOf(d), t))));
        const batch = rest
            .map((p) => [p, score.get(dirOf(p))! - (ROUTE_LIKE.test(p) ? 3 : 0) - (/(^|\/)(index|main|app|server)\.[cm]?[jt]sx?$/.test(p) ? 1 : 0)] as const)
            .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))
            .slice(0, Math.min(IMPORT_GRAPH_LIMITS.batch, reads - done))
            .map(([p]) => p);
        const asked = spend.fetched;
        const texts = await readAll(source.base, batch, spend, source.texts?.base);
        // Only files asked of the reader spend the reads; a text the Run already had is free, as a warm node was.
        done += spend.fetched - asked;
        if (!texts.size) return;
        for (const [p, text] of texts) {
            const node = await scannedNodeOf(p, text, g, spend);
            nodes.set(p, node);
            g.nodes.set(p, node);
        }
    }
}

/** The default project id of a `.firebaserc`; undefined when absent or not a plain id. */
function projectOf(text: string | null): string | undefined {
    const json = text === null ? undefined : parseJsonc(text);
    const id = (json as { projects?: { default?: unknown } } | undefined)?.projects?.default;
    return typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(id) ? id : undefined;
}

async function reach(
    source: Pick<TimedSource, 'base' | 'head' | 'texts' | 'signal' | 'budget' | 'deadline'>,
    g: CommitGraph,
    changedPaths: readonly string[],
    wanted: string[],
    spend: Spend,
): Promise<Reached> {
    const maxReads = importGraphReadsOf(source.budget);
    // A platform that reads one call a file spends the shared rate limit: once most reads were single calls (a batch that
    // leaves out a few large files does not count), the walk keeps the lower budget.
    const readCap = () => {
        const mostlySingle = (source.base.singleReads?.() ?? 0) * 2 > Math.max(reads, IMPORT_GRAPH_LIMITS.batch);
        return mostlySingle ? Math.min(maxReads, IMPORT_GRAPH_LIMITS.singleCallReads) : maxReads;
    };
    const outOfTime = () => Date.now() > source.deadline || source.signal?.aborted === true;
    const changed = new Set(changedPaths.filter(isGraphFile));
    // The changed files as the PR has them; the base graph never stores them.
    const nodes = new Map(g.nodes);
    const files = new Set(g.files);
    changed.forEach((f) => files.add(f));
    const view: CommitGraph = { ...g, files, ctx: { ...g.ctx, files } };
    const reader = source.head ?? source.base;
    // An unreadable changed file (or one past the call bound) is a null node: it reaches no route and stays unmapped.
    const changedTexts = outOfTime() ? new Map<string, string | null>() : await readAll(reader, [...changed], spend, source.head ? source.texts?.head : source.texts?.base);
    for (const [f, text] of changedTexts) nodes.set(f, await scannedNodeOf(f, text, view, spend));

    const candidates = g.paths.filter((p) => isGraphFile(p) && !changed.has(p));
    const dirSegs = new Map<string, string[]>();
    const segsOf = (d: string) => dirSegs.get(d) ?? (dirSegs.set(d, d ? d.split('/') : []), dirSegs.get(d)!);
    let reads = 0;
    let stopped: GraphOutcome['stopped'] | undefined;
    while (reads < readCap() && !outOfTime() && spend.callsLeft > 0 && spend.scanLeft > 0) {
        // Read next the unread files nearest what the walk has reached so far (routes-looking files first).
        const rev = reverseEdges(nodes);
        const reached = new Set<string>();
        let unresolved = 0;
        for (const t of wanted) {
            const w = walk(t, nodes, rev);
            w.reached.forEach((f) => reached.add(f));
            if (!w.routes.length) unresolved++;
        }
        // Every target already reaches a route: the nearest ones are known, more reads would only add farther ones.
        if (!unresolved) {
            stopped = 'routes';
            break;
        }
        wanted.forEach((t) => reached.add(t));
        const targetDirs = [...new Set([...reached].map(dirOf))].slice(0, 200).map(segsOf);
        const unread = candidates.filter((p) => !nodes.has(p));
        if (!unread.length) {
            stopped = 'exhausted';
            break;
        }
        const score = new Map<string, number>();
        for (const d of new Set(unread.map(dirOf))) {
            const s = segsOf(d);
            score.set(d, Math.min(...targetDirs.map((t) => distance(s, t))));
        }
        // The pages a route table renders are the ways in it names: read them before the files merely near the change.
        const pages = new Set<string>();
        for (const n of nodes.values()) if (n?.routesVia) for (const f of Object.keys(n.routesVia)) if (!nodes.has(f)) pages.add(f);
        const rank = (p: string) => score.get(dirOf(p))! - (ROUTE_LIKE.test(p) ? 3 : 0) - (pages.has(p) ? IMPORT_GRAPH_LIMITS.depth + 4 : 0);
        const batch = unread
            .map((p) => [p, rank(p)] as const)
            .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))
            .slice(0, Math.min(IMPORT_GRAPH_LIMITS.batch, readCap() - reads))
            .map(([p]) => p);
        // A reader of many files at once reads the whole batch in one call; else one call a file, a few at a time,
        // the clock checked between them.
        const step = source.base.readMany ? batch.length : IMPORT_GRAPH_LIMITS.parallel;
        for (let i = 0; i < batch.length && !outOfTime() && spend.callsLeft > 0 && spend.scanLeft > 0; i += step) {
            const asked = spend.fetched;
            const texts = await readAll(source.base, batch.slice(i, i + step), spend, source.texts?.base);
            // A text the Run already read (its commit graph went cold) is no read: only what the reader is asked counts.
            reads += spend.fetched - asked;
            for (const [p, text] of texts) {
                // An unreadable file is a null node: one importer fewer, never a route made up.
                const node = await scannedNodeOf(p, text, g, spend);
                nodes.set(p, node);
                g.nodes.set(p, node);
            }
        }
    }

    const rev = reverseEdges(nodes);
    const out: Record<string, ReachedRoute[]> = {};
    for (const t of wanted) {
        const routes = walk(t, nodes, rev).routes.slice(0, IMPORT_GRAPH_LIMITS.routesPerFile);
        if (routes.length) out[t] = routes;
    }
    stopped ??= outOfTime() ? 'time' : reads >= readCap() ? 'reads' : spend.callsLeft <= 0 ? 'calls' : spend.scanLeft <= 0 ? 'scan' : 'routes';
    return { routes: out, nodes, view, changedTexts, spend, graph: { stopped, reads, calls: spend.calls } };
}
