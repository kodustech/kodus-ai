import { posix } from 'path';

import { isCut, isSecretFile, READ_MANY_MAX, redactForModel, type RepoReader, repoPath } from './repo-reader';

// search_code of the test planner (ADR-069): a bounded, literal grep over the
// repository at one commit, read through the RepoReader (the Git API in
// production). Nothing is executed and no pattern is compiled from model
// text, so a search cannot hang on a pathological regex.

export const SEARCH_LIMITS = {
    /** Searches in one run. */
    searches: 12,
    /** Files one search reads one call each; it says when there were more candidates. */
    filesPerSearch: 80,
    /** Files one search reads when the reader has a batched read (readMany). */
    filesPerBatchedSearch: 1_000,
    /** Batched reads in flight. */
    batches: 4,
    /** Characters of file text one search reads in batches. */
    batchedChars: 24 * 1024 * 1024,
    /** Paths one search walks to find candidates. */
    candidates: 3_000,
    /** Directories one walk lists. */
    dirs: 400,
    /** Bytes of one file the search reads. */
    fileBytes: 256 * 1024,
    /** Changed files' directories searched on their own when the search of the whole commit stopped early. */
    dirsBesideChange: 8,
    /** Of those, in flight, and how long after the first one a new one may still start. */
    dirsAtOnce: 2,
    besideMs: 10_000,
    /** Matching lines one search returns: every one is re-sent on each later step of the round. */
    matches: 25,
    lineChars: 200,
    minText: 3,
    maxText: 200,
    /** Files read in parallel. */
    parallel: 8,
} as const;

/** Paths a search never reads: secret files, generated or vendored trees, binaries. */
const SKIPPED_DIR = /(^|\/)(node_modules|vendor|dist|build|\.git|\.venv|\.pnpm-store|\.next|coverage|target|__pycache__)\//;
const BINARY = /\.(png|jpe?g|gif|webp|ico|svg|pdf|zip|gz|tgz|bz2|xz|tar|jar|war|class|so|dylib|dll|exe|bin|wasm|woff2?|ttf|eot|otf|mp[34]|mov|avi|lock|sum|min\.js|map)$/i;

export const isSearchable = (path: string) => !isSecretFile(path) && !SKIPPED_DIR.test(`${path}`) && !BINARY.test(path);

export interface SearchQuery {
    text: string;
    /** A directory to search under; absent: the changed files' directories first, then the root. */
    path?: string;
    ignoreCase?: boolean;
}

export interface SearchOutcome {
    matches: string[];
    scanned: number;
    /** Candidates past the per-search bound, not read. */
    skipped: number;
    /**
     * Set when the whole tree was searched where it is kept (RepoReader.grep): `scanned` counts every file, `skipped` the ones
     * that hold the text and are not shown, `truncated` says it did not read them all, and `unshown` counts the files read here
     * whose line could not be shown: it is past SEARCH_LIMITS.fileBytes, or the file could not be read.
     */
    wholeTree?: { truncated: boolean; unshown?: number };
}

/** What a search did not cover, in the words the model reads after its lines. */
export function searchTail(r: SearchOutcome): string {
    if (!r.wholeTree) return r.skipped > 0 ? `[searched ${r.scanned} files; ${r.skipped} more were left out: narrow with path]` : `[searched ${r.scanned} files]`;
    const unshown = r.wholeTree.unshown ? `; ${r.wholeTree.unshown} hold the text past their first ${SEARCH_LIMITS.fileBytes / 1024} KiB or could not be read, and are not shown` : '';
    if (r.wholeTree.truncated) return `[searched ${r.scanned} files, not all of them: narrow with path${unshown}]`;
    return r.skipped > 0 ? `[searched all ${r.scanned} files; ${r.skipped} more hold the text: narrow with path${unshown}]` : `[searched all ${r.scanned} files, built and vendored directories and files over 1 MiB apart${unshown}]`;
}

/**
 * The files a search reads, nearest first: under `path` when given, else the
 * directories of the changed files (the code that registers a changed
 * handler is usually next to it), then the rest of the tree, breadth first.
 */
export async function searchCandidates(reader: RepoReader, roots: string[]): Promise<string[]> {
    const out: string[] = [];
    const seenDirs = new Set<string>();
    const seenFiles = new Set<string>();
    const queue = [...roots];
    let listed = 0;
    while (queue.length && out.length < SEARCH_LIMITS.candidates && listed < SEARCH_LIMITS.dirs) {
        const dir = queue.shift()!;
        if (seenDirs.has(dir)) continue;
        seenDirs.add(dir);
        listed++;
        const entries = await reader.list(dir);
        const subdirs: string[] = [];
        for (const e of entries) {
            const full = dir ? `${dir}/${e}` : e;
            if (e.endsWith('/')) subdirs.push(full.replace(/\/+$/, ''));
            else if (!seenFiles.has(full) && isSearchable(full)) {
                seenFiles.add(full);
                out.push(full);
            }
        }
        for (const d of subdirs) if (!SKIPPED_DIR.test(`${d}/`)) queue.push(d);
    }
    return out.slice(0, SEARCH_LIMITS.candidates);
}

/** The directories a search without `path` starts from: each changed file's, then the root. */
export function searchRoots(changedPaths: string[]): string[] {
    const dirs = changedPaths.map((p) => posix.dirname(p)).map((d) => (d === '.' ? '' : d));
    return [...new Set([...dirs, ''])];
}

const extensionOf = (path: string) => posix.extname(path).toLowerCase();

/**
 * Every searchable file of the commit, in the order a caller of the changed
 * code is likely to be in: what sits beside a changed file, of any kind (a
 * route or a configuration file), then files of the changed files' own
 * extensions (whatever they are), by how much of the directory path they share.
 */
export function rankedForSearch(paths: readonly string[], changedPaths: readonly string[]): string[] {
    const extensions = new Set(changedPaths.map(extensionOf));
    const besides = new Set(changedPaths.map((p) => posix.dirname(p)));
    const dirs = [...besides].map((d) => (d === '.' ? [] : d.split('/')));
    const near = (path: string) => {
        const parts = path.split('/');
        return Math.max(
            0,
            ...dirs.map((d) => {
                let same = 0;
                while (same < d.length && d[same] === parts[same]) same++;
                return same;
            }),
        );
    };
    const kindOf = (path: string) => (besides.has(posix.dirname(path)) ? 0 : extensions.has(extensionOf(path)) ? 1 : 2);
    return paths
        .filter(isSearchable)
        .map((path) => ({ path, kind: kindOf(path), near: near(path) }))
        .sort((a, b) => a.kind - b.kind || b.near - a.near || a.path.localeCompare(b.path))
        .map((f) => f.path);
}

/** A batch's texts; a file too large for the platform fails the batch, so its files are then read alone and that one is left out. */
async function readBatch(reader: RepoReader, group: string[], cache: Map<string, string | null>): Promise<void> {
    try {
        const texts = await reader.readMany!(group, SEARCH_LIMITS.fileBytes);
        for (const f of group) cache.set(f, texts.get(f) ?? null);
    } catch (e) {
        const alone = await Promise.allSettled(group.map((f) => reader.read(f, SEARCH_LIMITS.fileBytes)));
        // Nothing could be read: the platform failed, not one file.
        if (alone.every((r) => r.status === 'rejected')) throw e;
        alone.forEach((r, i) => cache.set(group[i], r.status === 'fulfilled' ? r.value : null));
    }
}

/**
 * The files of the commit that hold the text. A search that stopped early holds the first ones in path order, wherever the
 * change is: without a path, the changed files' directories are then searched too, so what sits beside the change is ranked.
 */
async function grepNearChange(grep: NonNullable<RepoReader['grep']>, query: SearchQuery, under: string | undefined, changedPaths: string[]) {
    const fold = query.ignoreCase ? { ignoreCase: true } : {};
    const found = await grep(query.text, { ...(under ? { path: under } : {}), ...fold });
    if (!found?.truncated || under) return found;
    // The deepest first: a directory above another may stop early too, before it reaches the one below.
    const depth = (dir: string) => dir.split('/').length;
    const dirs = searchRoots(changedPaths).filter(Boolean).sort((a, b) => depth(b) - depth(a)).slice(0, SEARCH_LIMITS.dirsBesideChange);
    const paths = new Set(found.paths);
    const until = Date.now() + SEARCH_LIMITS.besideMs;
    for (let i = 0; i < dirs.length && Date.now() < until; i += SEARCH_LIMITS.dirsAtOnce) {
        const beside = await Promise.all(dirs.slice(i, i + SEARCH_LIMITS.dirsAtOnce).map((path) => grep(query.text, { path, ...fold })));
        for (const b of beside) for (const p of b?.paths ?? []) paths.add(p);
    }
    return { ...found, paths: [...paths] };
}

/** Runs one literal search; the reader's failures reach the caller. */
export async function searchCode(reader: RepoReader, query: SearchQuery, changedPaths: string[], cache: Map<string, string | null>): Promise<SearchOutcome> {
    const under = query.path !== undefined && query.path !== '' ? repoPath(query.path, { dir: true }) : undefined;
    const batched = !!reader.paths && !!reader.readMany;
    // The files that hold the text, found where the commit is kept: only those are read here, to hide their secrets and pick the lines.
    const found = batched && reader.grep ? await grepNearChange(reader.grep.bind(reader), query, under, changedPaths) : null;
    const candidates = found
        ? rankedForSearch(found.paths, changedPaths)
        : batched
        ? rankedForSearch((await reader.paths!()).filter((p) => !under || p === under || p.startsWith(`${under}/`)), changedPaths)
        : await searchCandidates(reader, under !== undefined ? [under] : searchRoots(changedPaths));
    const fold = (text: string) => (query.ignoreCase ? text.toLowerCase() : text);
    const needle = fold(query.text);
    const matches: string[] = [];
    let limit: number = batched ? SEARCH_LIMITS.filesPerBatchedSearch : SEARCH_LIMITS.filesPerSearch;
    let scanned = 0;
    let chars = 0;
    let unshown = 0;
    while (scanned < Math.min(limit, candidates.length) && matches.length < SEARCH_LIMITS.matches && chars < SEARCH_LIMITS.batchedChars) {
        // The first batch goes alone: it shows whether the platform reads a batch in one call or a call per file.
        const step = !batched ? SEARCH_LIMITS.parallel : scanned === 0 ? READ_MANY_MAX : READ_MANY_MAX * SEARCH_LIMITS.batches;
        const batch = candidates.slice(scanned, Math.min(scanned + step, limit));
        const missing = batch.filter((f) => !cache.has(f));
        if (batched) {
            const before = reader.singleReads?.() ?? 0;
            const groups = Array.from({ length: Math.ceil(missing.length / READ_MANY_MAX) }, (_, g) => missing.slice(g * READ_MANY_MAX, (g + 1) * READ_MANY_MAX));
            await Promise.all(groups.map((group) => readBatch(reader, group, cache)));
            // One file the batch did not settle is nothing; most of them means there is no batch read here.
            if (((reader.singleReads?.() ?? 0) - before) * 2 > missing.length) limit = SEARCH_LIMITS.filesPerSearch;
        } else {
            await Promise.all(missing.map(async (f) => cache.set(f, await reader.read(f, SEARCH_LIMITS.fileBytes))));
        }
        for (const file of batch) {
            if (matches.length >= SEARCH_LIMITS.matches) break;
            scanned++;
            const text = cache.get(file) ?? null;
            if (text === null) {
                unshown++;
                continue;
            }
            chars += text.length;
            if (!fold(text).includes(needle)) {
                if (isCut(text)) unshown++;
                continue;
            }
            // The file is redacted whole before its lines are matched, like a read (S-51): a secret that spans
            // lines (a PEM key) is never matched or shown line by line. Its line count is kept.
            const lines = redactForModel(file, text, { keepLines: true }).split('\n');
            for (const [n, line] of lines.entries()) {
                if (matches.length >= SEARCH_LIMITS.matches) break;
                if (fold(line).includes(needle)) matches.push(`${file}:${n + 1}: ${line.trim().slice(0, SEARCH_LIMITS.lineChars)}`);
            }
        }
    }
    if (found) return { matches, scanned: found.scanned, skipped: candidates.length - scanned, wholeTree: { truncated: found.truncated, ...(unshown ? { unshown } : {}) } };
    return { matches, scanned, skipped: candidates.length - scanned };
}
