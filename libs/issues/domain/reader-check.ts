/**
 * What a scan's reader check left on a finding: who else reads what its fix
 * would change, found by a literal search of the source at the scanned
 * commit. It never ran or tested anything, and an empty list is not "safe".
 */
export type ReaderKind = 'production' | 'test' | 'docs';

export interface ReaderPlace {
    file: string;
    line: number;
    kind: ReaderKind;
    /** Client-side JavaScript reads the cookie here: an httpOnly flip hides it. */
    clientRead?: true;
}

export interface ReaderCheck {
    /**
     * `clear`: a rule judged the change (see `judged`) and found no reader it
     * would break. Not "safe": only that rule's question was answered.
     * `breaks-reader`: the smallest fix in the text would break a reader.
     * `unchecked`: no rule judges this kind of change. The readers listed
     * (maybe none) were found, not judged; nothing to search also lands here.
     * `stale`: a file it read has changed since; the result is hidden.
     */
    status: 'clear' | 'breaks-reader' | 'unchecked' | 'stale';
    /**
     * The rule that judged the change. Set on every `clear` and
     * `breaks-reader` written since `unchecked` exists; a `clear` without it
     * is an older record that did not say whether a rule ran.
     */
    judged?: 'http-only';
    /** At most 20, production first. */
    readers: ReaderPlace[];
    /** How many hits there were before the cap. */
    totalReaders: number;
    /** The literals and scoped symbols searched, never a credential. */
    searchedLiterals: string[];
    checked: 'source-only';
    commitSha: string;
    /** Blob of every file read, to tell whether the result still holds. */
    blobShas: Record<string, string>;
}

/**
 * A result is stale when a file it read has another blob now, or when the
 * issue was last seen at a commit other than the one it was checked at
 * (a later scan stored the finding without a fresh check).
 */
export function readerCheckStale(
    check: Pick<ReaderCheck, 'commitSha' | 'blobShas'>,
    now: {
        lastSeenCommitSha?: string;
        blobs?: ReadonlyMap<string, string>;
    },
): boolean {
    if (now.lastSeenCommitSha && now.lastSeenCommitSha !== check.commitSha)
        return true;
    if (!now.blobs) return false;
    return Object.entries(check.blobShas).some(
        ([file, sha]) => now.blobs!.get(file) !== sha,
    );
}

/**
 * The check as a reader should see it: `stale` replaces what it found, and a
 * `clear` no rule is known to have judged reads `unchecked`. Older records
 * stored `clear` for every change the httpOnly rule did not cover, with no
 * field telling the two apart, so none of them is shown as judged.
 */
export function readerCheckForReader(
    check: ReaderCheck | undefined,
    now: Parameters<typeof readerCheckStale>[1],
): ReaderCheck | undefined {
    if (!check) return undefined;
    if (!readerCheckStale(check, now))
        return check.status === 'clear' && !check.judged
            ? { ...check, status: 'unchecked' }
            : check;
    return {
        ...check,
        status: 'stale',
        readers: [],
        totalReaders: 0,
    };
}
