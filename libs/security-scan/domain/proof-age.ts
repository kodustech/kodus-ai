/**
 * Which version of the code a finding was checked against, and whether a
 * later scan saw that code changed. Pure and import-free: the web bundles it.
 */

/** A commit and the blob of each file read at it. */
export type CodeStamp = {
    commitSha: string;
    /** Repository-relative paths, as git lists them. */
    files: { path: string; blob: string }[];
};

/** The most files a stamp keeps: the finding's own and its attack path. */
export const STAMP_MAX_FILES = 20;

const plainPath = (p: string) => p.replace(/^\.\//, '');

/**
 * The stamp of `paths` at a commit: the first path is the finding's own
 * file, the rest its attack path. A path git does not list is left out, and
 * no stamp is made when none is listed: nothing is tied to content then.
 */
export function stampOf(
    commitSha: string | undefined,
    blobs: ReadonlyMap<string, string>,
    paths: readonly (string | undefined)[],
): CodeStamp | undefined {
    if (!commitSha || !blobs.size) return undefined;
    const files: CodeStamp['files'] = [];
    const seen = new Set<string>();
    for (const raw of paths) {
        if (!raw) continue;
        const path = plainPath(raw);
        if (seen.has(path)) continue;
        seen.add(path);
        const blob = blobs.get(path);
        if (blob) files.push({ path, blob });
        if (files.length >= STAMP_MAX_FILES) break;
    }
    return files.length ? { commitSha, files } : undefined;
}

/**
 * Whether a later scan saw a file the proof was made on at another blob.
 * Nothing stored on either side (older records) is never outdated, and a
 * file the later scan did not record is not counted as changed.
 */
export function proofOutdated(
    proven: CodeStamp | undefined,
    seen: CodeStamp | undefined,
): boolean {
    if (!proven?.files?.length || !seen?.files?.length) return false;
    if (seen.commitSha === proven.commitSha) return false;
    const now = new Map(seen.files.map((f) => [plainPath(f.path), f.blob]));
    return proven.files.some((f) => {
        const blob = now.get(plainPath(f.path));
        return blob !== undefined && blob !== f.blob;
    });
}

/**
 * Per fingerprint, the stamp of the files a finding sits on (its own file
 * and its attack path) as a later scan saw them. One with no fingerprint,
 * or none of whose files git lists, gets none.
 */
export function seenStamps(
    commitSha: string | undefined,
    blobs: ReadonlyMap<string, string>,
    found: readonly {
        fingerprint?: string;
        filePath: string;
        attackPath?: { file: string }[];
    }[],
): Record<string, CodeStamp> {
    const out: Record<string, CodeStamp> = {};
    for (const f of found) {
        if (!f.fingerprint) continue;
        const stamp = stampOf(commitSha, blobs, [
            f.filePath,
            ...(f.attackPath ?? []).map((step) => step.file),
        ]);
        if (stamp) out[f.fingerprint] = stamp;
    }
    return out;
}
