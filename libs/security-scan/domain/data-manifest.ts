import { posix } from 'node:path';

import { isFileMatchingGlobCaseInsensitive } from '@libs/common/utils/glob-utils';
import {
    isSecretFilePath,
    withoutSecretFileLines,
} from '@libs/common/utils/tool-output/secret-files';

/**
 * What a Deep Scan sends to the model provider, and what it refuses to read.
 *
 * Two parts: a deny-list of credential files (the shared one plus the files
 * it misses) applied to every route a repository file takes into a prompt,
 * and a record of every read that did feed a prompt. The record holds paths
 * and byte counts, never file text.
 */

/**
 * Credential files, by name, for the Deep Scan's own read guard and the
 * "credential file committed" check. The shared list (SECRET_FILE_GLOBS)
 * carries the same names, so every agent's tools refuse them too; the one
 * entry only this list holds is the gcloud config folder.
 */
export const DEEP_SCAN_EXTRA_SECRET_GLOBS = [
    '**/.npmrc',
    '**/.pypirc',
    '**/.netrc',
    '**/_netrc',
    '**/.git-credentials',
    '**/.pgpass',
    '**/.htpasswd',
    '**/.vault-token',
    '**/*.tfstate',
    '**/*.tfstate.*',
    '**/*.tfvars',
    '**/*.tfvars.json',
    '**/kubeconfig',
    '**/kubeconfig.*',
    '**/.kube/config',
    '**/.aws/credentials',
    '**/.docker/config.json',
    '**/.config/gcloud/**',
    '**/application_default_credentials.json',
    '**/*service-account*.json',
    '**/*serviceaccount*.json',
    '**/*.kdbx',
];

/** Templates carry names, not values: `.npmrc.example`, `x.tfvars.sample`. */
const TEMPLATE_SUFFIX = /\.(example|sample|template|dist)$/i;

function normalized(path: string): string {
    return posix.normalize(path).replace(/^\.?\/+/, '');
}

export function isDeepScanDeniedPath(path: string): boolean {
    if (isSecretFilePath(path)) return true;
    const clean = normalized(path);
    if (!clean || clean === '.') return false;
    if (TEMPLATE_SUFFIX.test(clean)) return false;
    return isFileMatchingGlobCaseInsensitive(
        clean,
        DEEP_SCAN_EXTRA_SECRET_GLOBS,
    );
}

/**
 * What a name from the list above is, in our words, for the "credential file
 * committed" check. A glob without an entry here is "Other credential file".
 */
export const SENSITIVE_KIND_OTHER = 'Other credential file';
export const EXTRA_GLOB_KINDS: Record<string, string> = {
    '**/.npmrc': 'Package registry token file',
    '**/.pypirc': 'Package registry token file',
    '**/.netrc': 'Package registry token file',
    '**/_netrc': 'Package registry token file',
    '**/.git-credentials': 'Git credentials',
    '**/.pgpass': 'Password database',
    '**/.htpasswd': 'Password database',
    '**/.vault-token': SENSITIVE_KIND_OTHER,
    '**/*.tfstate': 'Terraform state',
    '**/*.tfstate.*': 'Terraform state',
    '**/*.tfvars': 'Terraform variables',
    '**/*.tfvars.json': 'Terraform variables',
    '**/kubeconfig': 'Kubernetes config',
    '**/kubeconfig.*': 'Kubernetes config',
    '**/.kube/config': 'Kubernetes config',
    '**/.aws/credentials': 'AWS credentials file',
    '**/.docker/config.json': 'Docker config',
    '**/.config/gcloud/**': 'Cloud service-account key file',
    '**/application_default_credentials.json': 'Cloud service-account key file',
    '**/*service-account*.json': 'Cloud service-account key file',
    '**/*serviceaccount*.json': 'Cloud service-account key file',
    '**/*.kdbx': 'Password database',
};

/**
 * The kind of a committed credential file, from its name alone, or undefined
 * when the path is not one of the extra list. The shared list (.env files,
 * keys) is not reported here, and templates are exempt. Never reads the file.
 */
export function sensitiveFileKind(path: string): string | undefined {
    const clean = normalized(path);
    if (!clean || clean === '.' || TEMPLATE_SUFFIX.test(clean))
        return undefined;
    for (const glob of DEEP_SCAN_EXTRA_SECRET_GLOBS)
        if (isFileMatchingGlobCaseInsensitive(clean, [glob]))
            return EXTRA_GLOB_KINDS[glob] ?? SENSITIVE_KIND_OTHER;
    return undefined;
}

export function deepScanRefusal(path: string): string {
    return `${path} is a credential file. Deep Scan does not read it.`;
}

/**
 * Bulk data is not application code: eval datasets, large JSON, lockfiles and
 * minified bundles. A lens search that returns their lines spends the scan on
 * text no check can use. They are left out of search output and capped on a
 * direct read; the credential deny-list runs first and is independent.
 */
const LOCKFILE_NAMES = new Set([
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'bun.lock',
    'bun.lockb',
    'go.sum',
    'cargo.lock',
    'poetry.lock',
]);
const DATA_EXTENSION = /\.(jsonl|ndjson|csv|tsv|parquet)$/i;
const MINIFIED = /\.(min\.js|min\.css|map)$/i;
const DATA_DIRECTORY =
    /(^|\/)(evals?|datasets?|fixtures?|__fixtures__|testdata|benchmarks?|security-benchmark|snapshots?|__snapshots__)\//i;

/** A search line from a data file longer than this is left out. */
export const BULK_LINE_BYTES = 2000;
/** A direct read of a data file returns at most this much. */
export const BULK_READ_BYTES = 8 * 1024;
/** Left-out paths kept by name on the manifest. */
export const MAX_LEFT_OUT_PATHS = 50;
const MAX_LEFT_OUT_TRACKED = 5000;

export type BulkKind = 'lockfile' | 'bundle' | 'data';

/** Why a path is bulk data (not app code), or undefined for app code. */
export function bulkDataKind(path: string): BulkKind | undefined {
    const clean = normalized(path);
    if (!clean) return undefined;
    const name = (clean.split('/').pop() ?? '').toLowerCase();
    if (LOCKFILE_NAMES.has(name)) return 'lockfile';
    if (MINIFIED.test(name)) return 'bundle';
    if (DATA_EXTENSION.test(name)) return 'data';
    if (/\.json$/i.test(name) && DATA_DIRECTORY.test(clean)) return 'data';
    return undefined;
}

export function isBulkDataPath(path: string): boolean {
    return bulkDataKind(path) !== undefined;
}

/** Whether a search line of this size from this path is left out. */
export function leavesOutSearchLine(path: string, lineBytes: number): boolean {
    const kind = bulkDataKind(path);
    return !!kind && (kind !== 'data' || lineBytes > BULK_LINE_BYTES);
}

/**
 * Whether one search output line (`path:line:text`) is left out as bulk data.
 * Every boundary before a line number is tried, as a path can hold ":" or "-".
 */
function bulkLine(tagged: string): { path: string; bytes: number } | undefined {
    const line = tagged.replace(REPOSITORY_TAG, '');
    const bytes = Buffer.byteLength(tagged, 'utf8') + 1;
    BOUNDARY.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = BOUNDARY.exec(line))) {
        if (match.index === 0) continue;
        if (match.index > MAX_PATH_LENGTH) break;
        const path = line.slice(0, match.index);
        if (!bulkDataKind(path)) continue;
        return leavesOutSearchLine(path, bytes) ? { path, bytes } : undefined;
    }
    return undefined;
}

/** Search output without the long lines of data files, and what fell. */
export function withoutBulkLines(output: string): {
    text: string;
    left: Array<{ path: string; bytes: number }>;
} {
    const left: Array<{ path: string; bytes: number }> = [];
    const out: string[] = [];
    for (const line of output.split('\n')) {
        const bulk = line ? bulkLine(line) : undefined;
        if (bulk) left.push(bulk);
        else out.push(line);
    }
    if (!left.length) return { text: output, left };
    const paths = new Set(left.map((l) => l.path));
    while (out.length && out[out.length - 1] === '') out.pop();
    out.push(
        `kodus: ${left.length} lines from ${paths.size} data files left out (large data, lockfiles, minified bundles). Read a file directly to see its head.`,
    );
    return { text: out.join('\n'), left };
}

function sizeText(bytes: number): string {
    if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${bytes} bytes`;
}

/** The first BULK_READ_BYTES of a data file's text, whole lines, with a note. */
export function cappedDataRead(path: string, text: string): string {
    const size = Buffer.byteLength(text, 'utf8');
    if (size <= BULK_READ_BYTES) return text;
    let head = '';
    for (const line of text.split('\n')) {
        const next = head ? `${head}\n${line}` : line;
        if (Buffer.byteLength(next, 'utf8') > BULK_READ_BYTES) break;
        head = next;
    }
    // A single line longer than the cap: cut it by bytes.
    if (!head)
        head = Buffer.from(text, 'utf8')
            .subarray(0, BULK_READ_BYTES)
            .toString('utf8');
    return `${head}\nkodus: ${path} is a data file (${sizeText(size)}); the first 8 KiB are shown.`;
}

/** The file text each prefixed line of a search came from. */
const REPOSITORY_TAG = /^\[([^\]\s]+)\] /;
const BOUNDARY = /[:-]\d+[:-]/g;
const MAX_PATH_LENGTH = 4096;
/**
 * Cheap screen: only a name one of the extra globs could judge. A search
 * prints the path as it was asked for (`.aws/./credentials`), so the names
 * that need their folder pass on the name alone and the path decides.
 */
const EXTRA_NAME_HINT =
    /(npmrc|pypirc|netrc|credentials|pgpass|htpasswd|vault-token|tfstate|tfvars|kubeconfig|[\\/]config(\.json)?$|gcloud|service-?account|kdbx)/i;

/** The path and repository tag a search output line starts with, if any. */
export function pathOfLine(
    tagged: string,
): { path: string; repo?: string } | undefined {
    const tag = REPOSITORY_TAG.exec(tagged);
    const line = tag ? tagged.slice(tag[0].length) : tagged;
    BOUNDARY.lastIndex = 0;
    const match = BOUNDARY.exec(line);
    if (!match || match.index === 0 || match.index > MAX_PATH_LENGTH)
        return undefined;
    return { path: line.slice(0, match.index), repo: tag?.[1] };
}

/**
 * Whether a line of search output comes from a denied file. rg prints
 * `path:line:text` and `path-line-text`; every boundary before a line number
 * is tried, since a path can hold ":" or "-" itself.
 */
function lineFromDeniedFile(tagged: string): boolean {
    const line = tagged.replace(REPOSITORY_TAG, '');
    BOUNDARY.lastIndex = 0;
    let match: RegExpExecArray | null;
    let prefixed = false;
    while ((match = BOUNDARY.exec(line))) {
        prefixed = true;
        if (match.index > MAX_PATH_LENGTH) break;
        const prefix = line.slice(0, match.index);
        if (EXTRA_NAME_HINT.test(prefix) && isDeepScanDeniedPath(prefix))
            return true;
    }
    return !prefixed && line.length <= MAX_PATH_LENGTH
        ? EXTRA_NAME_HINT.test(line.trim()) && isDeepScanDeniedPath(line.trim())
        : false;
}

/** Search output without the lines of any denied file, and how many fell. */
export function withoutDeniedLines(output: string): {
    text: string;
    dropped: Array<{ path: string; repo?: string }>;
} {
    const shared = withoutSecretFileLines(output);
    const dropped: Array<{ path: string; repo?: string }> = [];
    if (shared !== output) {
        // The shared filter does not say which paths it dropped.
        const kept = new Set(shared.split('\n'));
        for (const line of output.split('\n')) {
            if (kept.has(line)) continue;
            const found = pathOfLine(line) ?? {
                path: line.replace(REPOSITORY_TAG, '').trim(),
            };
            if (found.path && found.path !== '--') dropped.push(found);
        }
    }
    const lines = shared.split('\n');
    const out: string[] = [];
    for (const line of lines) {
        if (line && lineFromDeniedFile(line)) {
            dropped.push(
                pathOfLine(line) ?? {
                    path: line.replace(REPOSITORY_TAG, '').trim(),
                },
            );
            continue;
        }
        out.push(line);
    }
    return { text: out.join('\n'), dropped };
}

/** Words of a command, with single-quoted parts kept whole. */
function shellWords(command: string): string[] {
    const words: string[] = [];
    const re = /'((?:[^']|'\\'')*)'|(\S+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(command))) {
        words.push((m[1] ?? m[2]).replace(/'\\''/g, "'"));
    }
    return words;
}

/**
 * The search command the grep tool builds names a pattern, globs and a path.
 * Only the globs and the path say what is read: the pattern is text to find,
 * so searching for the word "kubeconfig" stays allowed.
 */
function rgReads(command: string): string[] | undefined {
    if (!/^rg\s/.test(command)) return undefined;
    const words = shellWords(command);
    const reads: string[] = [];
    let afterDashes = false;
    for (let i = 1; i < words.length; i++) {
        const w = words[i];
        if (afterDashes) {
            reads.push(w);
        } else if (w === '--') {
            afterDashes = true;
        } else if (w === '-e' || w === '-C' || w === '-A' || w === '-B') {
            i++;
        } else if (w === '--glob') {
            reads.push((words[++i] ?? '').replace(/^!+/, ''));
        } else if (!w.startsWith('-')) {
            return undefined;
        }
    }
    return afterDashes ? reads : undefined;
}

/** A command that names a credential file reads it: refused whole. */
export function deniedPathInCommand(command: string): string | undefined {
    const reads = rgReads(command.trim());
    if (reads) {
        // A glob restricts the search to those names: it reads them.
        for (const r of reads) {
            if (r && isDeepScanDeniedPath(r)) return r;
        }
        return undefined;
    }
    for (const raw of command.split(/[\s'"`;|&<>()=,]+/)) {
        const token = raw.replace(/^!+/, '');
        if (token && isDeepScanDeniedPath(token)) return token;
    }
    return undefined;
}

export type ManifestVia = string;

export interface ManifestPath {
    path: string;
    repo?: string;
    bytes: number;
    reads: number;
    via: string[];
}

export interface DataManifest {
    /** Host the prompts went to. */
    provider: string;
    model: string;
    /** At most MAX_LISTED_PATHS, by bytes descending. Totals cover all. */
    paths: ManifestPath[];
    refused: Array<{ path: string; repo?: string; count: number }>;
    totals: {
        pathsSent: number;
        bytesSent: number;
        refusedCount: number;
        /** Command output no path could be read from. */
        unattributedBytes: number;
        /** Metered by the provider: the other side of what is attributed. */
        promptInputTokens: number;
    };
    /** Paths past the listed ones. */
    truncated?: number;
    /** Bulk data kept out of search output: counts and names, never text. */
    leftOut?: { lines: number; paths: number; bytes: number; names?: string[] };
    /** Reads made after the scan closed (fix checks). */
    later?: Array<{
        at: string;
        kind: 'fix-check';
        path: string;
        bytes: number;
        model: string;
        /** Not read: the file is a credential file. */
        refused?: true;
    }>;
}

export const MAX_LISTED_PATHS = 2000;

const FIXED_HOSTS: Record<string, string> = {
    openai: 'api.openai.com',
    anthropic: 'api.anthropic.com',
    google_gemini: 'generativelanguage.googleapis.com',
    open_router: 'openrouter.ai',
    novita: 'api.novita.ai',
    moonshot: 'api.moonshot.ai',
    zai: 'api.z.ai',
};

/** The host a slot's requests go to: its own address, else the provider's. */
export function providerHost(slot?: {
    provider?: string;
    baseURL?: string;
    vertexLocation?: string;
    awsRegion?: string;
}): string {
    if (!slot) return 'unknown';
    if (slot.baseURL) {
        try {
            const host = new URL(slot.baseURL).host;
            if (host) return host;
        } catch {
            // Fall through to the provider's own host.
        }
    }
    if (slot.provider === 'google_vertex')
        return slot.vertexLocation
            ? `${slot.vertexLocation}-aiplatform.googleapis.com`
            : 'aiplatform.googleapis.com';
    if (slot.provider === 'amazon_bedrock' && slot.awsRegion)
        return `bedrock-runtime.${slot.awsRegion}.amazonaws.com`;
    return (slot.provider && FIXED_HOSTS[slot.provider]) || 'unknown';
}

const bytesOf = (text: string) => Buffer.byteLength(text, 'utf8');

/** What one scan's reads add up to. Holds paths and counts, never text. */
export class DataManifestRecorder {
    private readonly sent = new Map<string, ManifestPath>();
    private readonly refusals = new Map<string, number>();
    private unattributed = 0;
    private provider = 'unknown';
    private model = '';
    private dirty = false;
    private left = { lines: 0, bytes: 0 };
    private leftAll = new Set<string>();
    private carriedLeftPaths = 0;
    private lateEntries: NonNullable<DataManifest['later']> = [];

    /** Continues a stored manifest: a scan's later jobs add to it. */
    static from(stored?: DataManifest): DataManifestRecorder {
        const recorder = new DataManifestRecorder();
        if (!stored) return recorder;
        for (const p of stored.paths) {
            recorder.sent.set(`${p.repo ?? ''}\0${p.path}`, {
                ...p,
                via: [...p.via],
            });
        }
        for (const r of stored.refused)
            recorder.refusals.set(`${r.repo ?? ''}\0${r.path}`, r.count);
        recorder.unattributed = stored.totals.unattributedBytes;
        recorder.provider = stored.provider;
        recorder.model = stored.model;
        recorder.lateEntries = [...(stored.later ?? [])];
        if (stored.leftOut) {
            recorder.left = {
                lines: stored.leftOut.lines,
                bytes: stored.leftOut.bytes,
            };
            for (const n of stored.leftOut.names ?? []) recorder.leftAll.add(n);
            recorder.carriedLeftPaths = Math.max(
                0,
                stored.leftOut.paths - recorder.leftAll.size,
            );
        }
        // Paths past the cap were not kept: their totals carry over.
        recorder.carriedPaths = stored.truncated ?? 0;
        recorder.carriedBytes =
            stored.totals.bytesSent -
            stored.paths.reduce((sum, p) => sum + p.bytes, 0);
        return recorder;
    }

    private carriedPaths = 0;
    private carriedBytes = 0;

    setModel(provider: string, model: string): void {
        if (this.provider !== provider || this.model !== model) {
            this.provider = provider;
            this.model = model;
            this.dirty = true;
        }
    }

    /** Text of `path` went to the model: `bytes` of it, through `via`. */
    record(path: string, bytes: number, via: ManifestVia, repo?: string): void {
        const clean = normalized(path);
        if (!clean) return;
        const key = `${repo ?? ''}\0${clean}`;
        const entry = this.sent.get(key);
        if (entry) {
            entry.bytes += bytes;
            entry.reads += 1;
            if (!entry.via.includes(via)) entry.via.push(via);
        } else {
            this.sent.set(key, {
                path: clean,
                ...(repo && { repo }),
                bytes,
                reads: 1,
                via: [via],
            });
        }
        this.dirty = true;
    }

    recordText(
        path: string,
        text: string,
        via: ManifestVia,
        repo?: string,
    ): void {
        this.record(path, bytesOf(text), via, repo);
    }

    refuse(path: string, repo?: string): void {
        const key = `${repo ?? ''}\0${normalized(path) || path}`;
        this.refusals.set(key, (this.refusals.get(key) ?? 0) + 1);
        this.dirty = true;
    }

    /** Lines of bulk data kept out of a search: counted, never stored. */
    leaveOut(items: Array<{ path: string; bytes: number }>): void {
        for (const item of items) {
            this.left.lines += 1;
            this.left.bytes += item.bytes;
            if (this.leftAll.size < MAX_LEFT_OUT_TRACKED)
                this.leftAll.add(normalized(item.path) || item.path);
        }
        if (items.length) this.dirty = true;
    }

    addUnattributed(bytes: number): void {
        if (bytes <= 0) return;
        this.unattributed += bytes;
        this.dirty = true;
    }

    /**
     * Search or command output: each prefixed line is credited to its path,
     * the rest is counted as output no path could be read from.
     */
    recordOutput(output: string, via: ManifestVia, namesOnly = false): void {
        for (const line of output.split('\n')) {
            if (!line) continue;
            const size = bytesOf(line) + 1;
            const located = namesOnly
                ? { path: line.replace(REPOSITORY_TAG, '').trim() }
                : pathOfLine(line);
            if (located?.path) {
                this.record(
                    located.path,
                    size,
                    via,
                    'repo' in located ? located.repo : undefined,
                );
            } else this.addUnattributed(size);
        }
    }

    /** Whether anything changed since the last snapshot. */
    get changed(): boolean {
        return this.dirty;
    }

    /** A fix check, after the scan closed: kept apart from the scan's reads. */
    later(entry: NonNullable<DataManifest['later']>[number]): void {
        this.lateEntries.push(entry);
        this.dirty = true;
    }

    snapshot(inputTokens = 0): DataManifest {
        const all = [...this.sent.values()].sort(
            (a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path),
        );
        const listed = all.slice(0, MAX_LISTED_PATHS);
        const listedBytes = listed.reduce((sum, p) => sum + p.bytes, 0);
        const allBytes = all.reduce((sum, p) => sum + p.bytes, 0);
        const hidden = all.length - listed.length + this.carriedPaths;
        this.dirty = false;
        const refused = [...this.refusals.entries()]
            .map(([key, count]) => {
                const [repo, path] = key.split('\0');
                return { path, ...(repo && { repo }), count };
            })
            .sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
        return {
            provider: this.provider,
            model: this.model,
            paths: listed.map((p) => ({ ...p, via: [...p.via] })),
            refused: refused.slice(0, MAX_LISTED_PATHS),
            totals: {
                pathsSent: all.length + this.carriedPaths,
                bytesSent: Math.max(allBytes, listedBytes) + this.carriedBytes,
                refusedCount: refused.length,
                unattributedBytes: this.unattributed,
                promptInputTokens: inputTokens,
            },
            ...(hidden > 0 && { truncated: hidden }),
            ...(this.left.lines > 0 && {
                leftOut: {
                    lines: this.left.lines,
                    paths: this.leftAll.size + this.carriedLeftPaths,
                    bytes: this.left.bytes,
                    names: [...this.leftAll].slice(0, MAX_LEFT_OUT_PATHS),
                },
            }),
            ...(this.lateEntries.length && {
                later: this.lateEntries.slice(-200),
            }),
        };
    }
}

/** The reads a scan hands its lenses: the sandbox's own object shape. */
export interface GuardedCommands {
    grep: (
        pattern: string,
        path: string,
        glob?: string,
        options?: unknown,
    ) => Promise<string>;
    read: (
        path: string,
        start: number,
        end: number,
        root?: string,
    ) => Promise<string>;
    listDir: (path: string, maxDepth: number) => Promise<string>;
    exec?: (command: string) => Promise<{
        stdout: string;
        stderr: string;
        exitCode: number;
        truncated?: boolean;
    }>;
    hold?: <T>(work: () => Promise<T>) => Promise<T>;
}

/**
 * The sandbox's read tools with the deny-list in front and the record behind:
 * a denied path never reaches the sandbox, and what comes back is counted.
 * Names a lens lists (listDir) are not file text and pass.
 */
export function guardRemoteCommands<T extends GuardedCommands>(
    rc: T,
    recorder: DataManifestRecorder,
    /** The linked repository a clone root belongs to. */
    repoOfRoot?: (root: string) => string | undefined,
    via = 'tool',
): T {
    const guarded: GuardedCommands = {
        ...rc,
        read: async (path, start, end, root) => {
            const repo = root ? repoOfRoot?.(root) : undefined;
            if (isDeepScanDeniedPath(path)) {
                recorder.refuse(path, repo);
                return deepScanRefusal(path);
            }
            let text = await rc.read(path, start, end, root);
            if (isBulkDataPath(path) && typeof text === 'string')
                text = cappedDataRead(path, text);
            recorder.recordText(path, text, via, repo);
            return text;
        },
        grep: async (pattern, path, glob, options) => {
            if (isDeepScanDeniedPath(path)) {
                recorder.refuse(path);
                return deepScanRefusal(path);
            }
            const out = await rc.grep(pattern, path, glob, options);
            if (typeof out !== 'string') return out;
            const denied = withoutDeniedLines(out);
            for (const d of denied.dropped) recorder.refuse(d.path, d.repo);
            const { text, left } = withoutBulkLines(denied.text);
            recorder.leaveOut(left);
            recorder.recordOutput(text, via);
            return text;
        },
    };
    if (rc.exec) {
        const exec = rc.exec.bind(rc);
        guarded.exec = async (command) => {
            const named = deniedPathInCommand(command);
            if (named) {
                recorder.refuse(named);
                // The search tool reads an empty exit 1 as "no matches"; the
                // words "not allowed" send it to the guarded search, which
                // answers with the refusal.
                return {
                    stdout: `${deepScanRefusal(named)} (not allowed)`,
                    stderr: deepScanRefusal(named),
                    exitCode: 1,
                };
            }
            const result = await exec(command);
            const denied = withoutDeniedLines(result.stdout ?? '');
            for (const d of denied.dropped) recorder.refuse(d.path, d.repo);
            const { text, left } = withoutBulkLines(denied.text);
            recorder.leaveOut(left);
            recorder.recordOutput(text, 'exec');
            return { ...result, stdout: text };
        };
    }
    return guarded as T;
}
