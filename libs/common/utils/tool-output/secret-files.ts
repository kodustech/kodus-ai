import { posix } from 'node:path';

import { isFileMatchingGlobCaseInsensitive } from '@libs/common/utils/glob-utils';

const KEY_FILE_GLOBS = [
    '**/.env*',
    '**/*.pem',
    '**/*.key',
    '**/*.p12',
    '**/*.pfx',
    '**/*.jks',
    '**/*.keystore',
    '**/id_rsa*',
    '**/id_dsa*',
    '**/id_ecdsa*',
    '**/id_ed25519*',
];

/**
 * Tool config files that carry a token or password when committed: package
 * registry and git credentials, Terraform state and variables, cluster and
 * cloud credential files, password stores.
 */
const CREDENTIAL_FILE_GLOBS = [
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
    '**/application_default_credentials.json',
    '**/*service-account*.json',
    '**/*serviceaccount*.json',
    '**/*.kdbx',
];

/**
 * Files that hold credentials when a repository commits them: env files,
 * private keys and keystores, and tool credential files. Their content would
 * reach the model provider and the review's trace, so no agent tool returns it.
 */
export const SECRET_FILE_GLOBS = [...KEY_FILE_GLOBS, ...CREDENTIAL_FILE_GLOBS];

/** Env file templates: variable names, not values. */
const ENV_TEMPLATE = /(^|\/)\.env\.(example|sample|template|dist)$/i;
/** Templates of the tool credential files: `.npmrc.example`, `x.tfvars.sample`. */
const TEMPLATE_SUFFIX = /\.(example|sample|template|dist)$/i;
/** Code named after the tool (`kubeconfig.go`, `kubeconfig.ts`): read it. */
const SOURCE_FILE =
    /\.(?:[cm]?[jt]sx?|go|py|rb|java|kts?|rs|cs|php|swift|scala|c|cc|cpp|h|hpp|sh|md)$/i;

export function isSecretFilePath(filePath: string): boolean {
    // The sandbox resolves `a/./b` and `a/../b`: every spelling is one file.
    const normalized = posix.normalize(filePath).replace(/^\.?\/+/, '');
    if (!normalized || ENV_TEMPLATE.test(normalized)) return false;
    if (isFileMatchingGlobCaseInsensitive(normalized, KEY_FILE_GLOBS)) {
        return true;
    }
    if (TEMPLATE_SUFFIX.test(normalized) || SOURCE_FILE.test(normalized)) {
        return false;
    }
    return isFileMatchingGlobCaseInsensitive(normalized, CREDENTIAL_FILE_GLOBS);
}

export function secretFileRefusal(filePath: string): string {
    return `${filePath} is a secret file (credentials or keys); its content is not shown.`;
}

/**
 * Drops the lines of grep output that come from a secret file. rg prints
 * `path:line:text` for a match and `path-line-text` for a context line;
 * with namesOnly, the bare path; a linked repository's lines carry its tag. A path can hold ":" or "-" itself, so every
 * candidate prefix ending before a line number is tested.
 */
export function withoutSecretFileLines(output: string): string {
    const lines = output.split('\n');
    const kept = lines.filter((line) => !lineFromSecretFile(line));
    if (kept.length === lines.length) return output;
    // A `--` group separator is kept only between two groups that remain.
    const out: string[] = [];
    for (const line of kept) {
        if (line === '--' && (!out.length || out[out.length - 1] === '--')) {
            continue;
        }
        out.push(line);
    }
    if (out[out.length - 1] === '--') out.pop();
    return out.join('\n');
}

/** Linked-repository grep tags each line with `[owner/repo] `. */
const REPOSITORY_TAG = /^\[[^\]\s]+\] /;

/**
 * rg prints the path first, and no path is longer than this: a boundary
 * further in is inside the matched text. Without this bound every boundary
 * of a long line (minified code, data files) re-tested the whole prefix,
 * O(length x boundaries): a 135 KB line held the worker for 21s and a
 * 291 KB one for 181s, until the ECS health check killed it (Nov 2026).
 */
const MAX_PATH_LENGTH = 4096;

/**
 * The last path segment every pattern in SECRET_FILE_GLOBS requires: a
 * cheap screen so only a plausible prefix pays for the full glob match.
 */
const SECRET_NAME_START =
    /^(?:\.env|id_(?:rsa|dsa|ecdsa|ed25519)|kubeconfig(?:\.|$))/i;
const SECRET_NAME_END =
    /(?:\.(?:pem|key|p12|pfx|jks|keystore|kdbx|tfvars|tfvars\.json))$/i;
/** State and every copy of it: `x.tfstate.1700000000.backup` too. */
const STATE_NAME = /\.tfstate(?:\.|$)/i;
/** Whole names: tested only when the name is this short. */
const CREDENTIAL_NAME =
    /^(?:\.npmrc|\.pypirc|\.netrc|_netrc|\.git-credentials|\.pgpass|\.htpasswd|\.vault-token|application_default_credentials\.json)$/i;
/**
 * Names too common to pass the screen alone (`config`, `credentials`): only
 * under the folder that makes them a credential file. Tested on the resolved
 * path, as the glob is.
 */
const NESTED_CREDENTIAL_TAIL =
    /(?:^|[\\/])\.(?:kube[\\/]config|aws[\\/]credentials|docker[\\/]config\.json)$/i;
/** Longer than any tail the pattern above tests. */
const NESTED_EDGE = 32;
const SERVICE_ACCOUNT_NAME = /service-?account.*\.json$/i;
/** Longer than any name start or extension the patterns above test. */
const NAME_EDGE = 32;
/** Longer than any whole name, or service-account file name, worth testing. */
const SHORT_NAME = 256;
/**
 * Tests only the name's head and tail, never the whole of it. The one regex
 * this replaces had an extension branch anchored only at the end, so every
 * test scanned the whole candidate: up to MAX_PATH_LENGTH characters, once
 * per `-N-` boundary of the line. On boundary-dense lines (SVG path data,
 * JSON of numbers) that was ~85% of the filter's time and held a worker for
 * minutes on a large `git log -p` (Nov 2026).
 */
const SECRET_BASENAME = {
    test: (name: string): boolean =>
        SECRET_NAME_START.test(name.slice(0, NAME_EDGE)) ||
        SECRET_NAME_END.test(name.slice(-NAME_EDGE)) ||
        (name.length <= SHORT_NAME &&
            (CREDENTIAL_NAME.test(name) ||
                STATE_NAME.test(name) ||
                SERVICE_ACCOUNT_NAME.test(name))),
};

const isSeparator = (c: number) => c === 47 || c === 92; // `/` or `\\`

/**
 * The `/` segments of the path read so far, resolved the way
 * `posix.normalize` (in isSecretFilePath) resolves them: `.` and empty
 * segments dropped, `..` removing the segment before it. Kept as the line is
 * walked, so a `..` boundary knows what it names without normalizing the
 * whole prefix again: per boundary that was O(prefix) more work, and every
 * such boundary went to the glob (~31ms each).
 */
class ResolvedSegments {
    private readonly stack: string[] = [];

    constructor(private readonly absolute: boolean) {}

    push(segment: string): void {
        if (segment === '' || segment === '.') return;
        if (segment === '..') {
            const top = this.stack[this.stack.length - 1];
            if (top !== undefined && top !== '..') this.stack.pop();
            else if (!this.absolute) this.stack.push('..');
            return;
        }
        this.stack.push(segment);
    }

    /** The last segment of the path once `pending` is appended, if any. */
    lastWith(pending: string): string | undefined {
        const n = this.stack.length;
        if (pending === '' || pending === '.') return this.stack[n - 1];
        if (pending !== '..') return pending;
        const top = this.stack[n - 1];
        if (top !== undefined && top !== '..') return this.stack[n - 2];
        return this.absolute ? undefined : '..';
    }

    /** The end of the last two segments of the path once `pending` is appended. */
    tailWith(pending: string): string {
        let n = this.stack.length;
        let last = pending;
        if (pending === '..') n -= 1;
        if (pending === '' || pending === '.' || pending === '..') {
            n -= 1;
            last = this.stack[n] ?? '';
        }
        const parent = this.stack[n - 1] ?? '';
        return `${parent.slice(-NESTED_EDGE)}/${last.slice(-NESTED_EDGE)}`;
    }
}

/**
 * The screen on what the glob matches: the resolved last segment, with `\\`
 * read as `/` (the glob does). A name only the glob can judge passes.
 */
function mightBeSecretName(name: string | undefined): boolean {
    if (name === undefined) return true;
    const path = name.replace(/\\/g, '/');
    let k = path.length;
    while (k > 0 && path.charCodeAt(k - 1) === 47) k--;
    const base = path.slice(path.lastIndexOf('/', k - 1) + 1, k);
    if (base === '' || base === '.' || base === '..') return true;
    return SECRET_BASENAME.test(base);
}

/**
 * Whether the path that ends at `end` could be a secret file: a cheap screen
 * on its last segment before the glob. `lastSep` is the last separator
 * before `end` (isSecretFilePath reads `\\` as one too), kept by the caller
 * as it walks the line, so no boundary scans the prefix again.
 */
function mightBeSecretPrefix(
    line: string,
    lastSep: number,
    end: number,
    resolvedLast: () => string | undefined,
): boolean {
    const base = line.slice(lastSep + 1, end);
    if (base !== '' && base !== '.' && base !== '..') {
        return SECRET_BASENAME.test(base);
    }
    // A trailing slash or `.` names the segment before it: walk back over
    // separators and `.` segments, then over that segment only.
    let k = end;
    for (;;) {
        while (k > 0 && isSeparator(line.charCodeAt(k - 1))) k--;
        if (
            k > 0 &&
            line.charCodeAt(k - 1) === 46 /* . */ &&
            (k === 1 || isSeparator(line.charCodeAt(k - 2)))
        ) {
            k -= 1;
            continue;
        }
        break;
    }
    let start = k;
    while (start > 0 && !isSeparator(line.charCodeAt(start - 1))) start--;
    const last = line.slice(start, k);
    if (last !== '' && last !== '..') return SECRET_BASENAME.test(last);
    // `..` (or nothing left): only normalization knows the segment.
    return mightBeSecretName(resolvedLast());
}

function lineFromSecretFile(tagged: string): boolean {
    const line = tagged.replace(REPOSITORY_TAG, '');
    const boundary = /[:-]\d+[:-]/g;
    let match: RegExpExecArray | null;
    let prefixed = false;
    // The last separator before the current boundary, found by one forward
    // pass over the line (boundaries come in order).
    let scanned = 0;
    let lastSep = -1;
    // The same pass resolves the `/` segments for a `..` boundary.
    const segments = new ResolvedSegments(line.charCodeAt(0) === 47);
    let segmentStart = 0;
    while ((match = boundary.exec(line))) {
        prefixed = true;
        if (match.index > MAX_PATH_LENGTH) break;
        for (; scanned < match.index; scanned++) {
            const c = line.charCodeAt(scanned);
            if (!isSeparator(c)) continue;
            lastSep = scanned;
            if (c === 47) {
                segments.push(line.slice(segmentStart, scanned));
                segmentStart = scanned + 1;
            }
        }
        const end = match.index;
        if (
            (mightBeSecretPrefix(line, lastSep, end, () =>
                segments.lastWith(line.slice(segmentStart, end)),
            ) ||
                NESTED_CREDENTIAL_TAIL.test(
                    segments.tailWith(line.slice(segmentStart, end)),
                )) &&
            isSecretFilePath(line.slice(0, end))
        )
            return true;
    }
    // A bare path (namesOnly). A match line is judged by its path alone:
    // its text can end in `.pem` too.
    return !prefixed && isSecretFilePath(line.trim());
}
