import { compileGlob } from './trigger-rules';

// Which pull requests an environment is for. A repository can be the primary of several environments (a monorepo's
// apps, or one product in two shapes such as cloud and self-hosted): the repository's mode still says WHEN the
// Runtime runs, and each environment's scope says WHICH of them a PR needs. An environment without a scope is for
// every PR of its repository, as before scopes existed.

export const ENVIRONMENT_SCOPE_LIMITS = {
    paths: 50,
    ignore: 50,
    diffMentions: 20,
    globChars: 256,
} as const;

/** A word a changed line may name: an identifier, an env var, a dotted name. Never a pattern. */
const MENTION = /^[A-Za-z0-9_$][A-Za-z0-9_.$-]{1,63}$/;

export interface EnvironmentScope {
    /** Globs, repository-relative: a PR changing a matching file needs this environment. Empty: only `diffMentions` decide. */
    paths: string[];
    /** Globs no decision counts (docs, the other app's tests): a PR changing only these does not need this environment. */
    ignore?: string[];
    /** Words: a changed line (added or removed) naming one makes the PR need this environment, wherever the file is. */
    diffMentions?: string[];
}

export type ScopeDecision =
    | { inScope: true; reason: 'no_scope' | 'path' | 'mention' | 'diff_cut'; detail?: string }
    | { inScope: false };

export class InvalidEnvironmentScopeError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'InvalidEnvironmentScopeError';
    }
}

const globList = (value: unknown, field: string, max: number): string[] => {
    if (!Array.isArray(value)) throw new InvalidEnvironmentScopeError(`scope.${field} must be a list of globs`);
    if (value.length > max) throw new InvalidEnvironmentScopeError(`scope.${field} takes at most ${max} globs`);
    const out = value.map((g) => (typeof g === 'string' ? g.trim() : g));
    for (const g of out) {
        if (typeof g !== 'string' || !g || g.length > ENVIRONMENT_SCOPE_LIMITS.globChars || g.startsWith('/') || g.split('/').includes('..')) {
            throw new InvalidEnvironmentScopeError(`scope.${field}: "${String(g).slice(0, 64)}" is not a repository-relative glob`);
        }
    }
    return [...new Set(out as string[])];
};

/** The scope an admin sent, normalized; null clears it (the environment is for every PR again). Throws on anything else. */
export function parseEnvironmentScope(value: unknown): EnvironmentScope | null {
    if (value === null) return null;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InvalidEnvironmentScopeError('scope must be { paths, ignore?, diffMentions? } or null');
    const raw = value as Record<string, unknown>;
    const unknownKey = Object.keys(raw).find((k) => !['paths', 'ignore', 'diffMentions'].includes(k));
    if (unknownKey) throw new InvalidEnvironmentScopeError(`scope.${unknownKey} is not a scope field`);
    const paths = globList(raw.paths ?? [], 'paths', ENVIRONMENT_SCOPE_LIMITS.paths);
    const ignore = raw.ignore === undefined ? [] : globList(raw.ignore, 'ignore', ENVIRONMENT_SCOPE_LIMITS.ignore);
    let diffMentions: string[] = [];
    if (raw.diffMentions !== undefined) {
        if (!Array.isArray(raw.diffMentions) || raw.diffMentions.length > ENVIRONMENT_SCOPE_LIMITS.diffMentions) {
            throw new InvalidEnvironmentScopeError(`scope.diffMentions takes at most ${ENVIRONMENT_SCOPE_LIMITS.diffMentions} words`);
        }
        diffMentions = [...new Set(raw.diffMentions.map((w) => (typeof w === 'string' ? w.trim() : w)))] as string[];
        const bad = diffMentions.find((w) => typeof w !== 'string' || !MENTION.test(w));
        if (bad !== undefined) throw new InvalidEnvironmentScopeError(`scope.diffMentions: "${String(bad).slice(0, 64)}" is not a word (letters, digits, _ . $ -)`);
    }
    if (!paths.length && !diffMentions.length) throw new InvalidEnvironmentScopeError('scope needs paths or diffMentions; send null for every PR');
    return { paths, ...(ignore.length ? { ignore } : {}), ...(diffMentions.length ? { diffMentions } : {}) };
}

/** A stored scope read back: a row a later version cannot read is treated as no scope, never as "no PR". */
export function scopeOf(stored: unknown): EnvironmentScope | null {
    try {
        return stored === null || stored === undefined ? null : parseEnvironmentScope(stored);
    } catch (e) {
        if (e instanceof InvalidEnvironmentScopeError) return null;
        throw e;
    }
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The changed lines of a unified diff (added or removed), without the file headers. */
function* changedLines(patch: string): Generator<string> {
    for (const line of patch.split('\n')) {
        if ((line.startsWith('+') && !line.startsWith('+++')) || (line.startsWith('-') && !line.startsWith('---'))) yield line.slice(1);
    }
}

type ScopedFile = { path: string; patch?: string; previousPath?: string };

/** A scope's globs and words, compiled once for a whole diff. */
function matcherOf(scope: EnvironmentScope) {
    const ignore = (scope.ignore ?? []).map(compileGlob);
    const paths = scope.paths.map(compileGlob);
    const word = scope.diffMentions?.length ? new RegExp(`(?<![A-Za-z0-9_$])(${scope.diffMentions.map(escapeRegex).join('|')})(?![A-Za-z0-9_$])`) : undefined;
    const counted = (p: string | undefined): p is string => !!p && !ignore.some((g) => g.test(p));
    const holds = (p: string | undefined): p is string => counted(p) && paths.some((g) => g.test(p));
    return {
        holds,
        /** The path of the file the globs name: the one it has, or the one it had before a rename. */
        pathOf: (f: ScopedFile) => [f.path, f.previousPath].find(holds),
        /** The word a changed line of the file names. */
        mentionIn: (f: ScopedFile): string | undefined => {
            if (!word || !(counted(f.path) || counted(f.previousPath))) return undefined;
            for (const line of changedLines(f.patch ?? '')) {
                const m = word.exec(line);
                if (m) return m[1];
            }
            return undefined;
        },
    };
}

/**
 * Whether a PR needs this environment. Pure and cheap: globs walk the path once, mentions are one regular expression
 * of fixed words per patch. A diff the product had to cut says nothing of the files it left out, so a PR whose kept
 * files miss the scope still needs the environment then: covering less than the PR changed is the error to avoid.
 */
export function decideScope(
    scope: EnvironmentScope | null | undefined,
    diff: { files: readonly ScopedFile[]; truncated: boolean; removedFiles?: readonly string[] },
): ScopeDecision {
    if (!scope) return { inScope: true, reason: 'no_scope' };
    const match = matcherOf(scope);
    for (const f of diff.files) {
        const hit = match.pathOf(f);
        if (hit) return { inScope: true, reason: 'path', detail: hit };
    }
    const removed = (diff.removedFiles ?? []).find(match.holds);
    if (removed) return { inScope: true, reason: 'path', detail: removed };
    for (const f of diff.files) {
        const word = match.mentionIn(f);
        if (word) return { inScope: true, reason: 'mention', detail: `${f.path}: ${word}` };
    }
    if (diff.truncated) return { inScope: true, reason: 'diff_cut' };
    return { inScope: false };
}

/**
 * The changed files that are another environment's to test: outside this environment's scope (its paths and its
 * mentions) and inside the paths of `others`, each with the name of the first that has it. An environment without a
 * scope is for the whole repository, so it leaves nothing and holds everything. A file no environment names stays
 * this one's: covering less than the PR changed is the error to avoid.
 */
export function filesOfOtherEnvironments(
    scope: EnvironmentScope | null | undefined,
    others: ReadonlyArray<{ name: string; scope?: EnvironmentScope | null }>,
    files: readonly ScopedFile[],
): Array<{ path: string; environment: string }> {
    if (!scope || !others.length) return [];
    const own = matcherOf(scope);
    const holders = others.map((o) => ({ name: o.name, holds: o.scope ? matcherOf(o.scope).pathOf : () => true }));
    return files.flatMap((f) => {
        if (own.pathOf(f) || own.mentionIn(f)) return [];
        const owner = holders.find((o) => o.holds(f));
        return owner ? [{ path: f.path, environment: owner.name }] : [];
    });
}

/**
 * Whether an environment publishes under a comment and check of its own: it shares its primary repository with other
 * environments and is not the one that keeps the repository's slot (the oldest environment without a scope). A
 * repository with one environment, and that oldest unscoped one, keep the comment and check they always had, so open
 * PRs keep updating the comment they already show.
 */
export function ownsPublishSlot(
    env: { environmentId: string; scope?: EnvironmentScope | null },
    siblings: ReadonlyArray<{ environmentId: string; scope?: EnvironmentScope | null; createdAt: string }>,
): boolean {
    if (siblings.length <= 1) return false;
    if (env.scope) return true;
    const keeper = siblings
        .filter((s) => !s.scope)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.environmentId.localeCompare(b.environmentId))[0];
    return keeper?.environmentId !== env.environmentId;
}
