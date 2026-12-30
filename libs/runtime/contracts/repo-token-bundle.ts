import { z } from 'zod';
import { COMMIT_SHA_PATTERN } from './commit-sha';

// A repository's download token with the tokens of the git submodules its recipe lists (recipe `submodules`), as the product
// seals it for one claim. The product mints it wherever it mints the repository's token; the worker opens it (one place,
// HubEnvironmentRuntime.fetchOf), hands the cell the repository's token as before and the submodules as claim.acquire
// `submodules`. A token with no submodules is sealed as the plain token, so nothing changes for a recipe that lists none.

export const REPO_TOKEN_BUNDLE_PREFIX = 'kodus-repo-bundle:v1:';

/** The most submodule entries one bundle carries (libs/runtime/protocol/recipe.ts RECIPE_MAX_SUBMODULES). */
export const MAX_BUNDLED_SUBMODULES = 16;

/** The longest bundle text: sealed (about 4/3 of it plus the envelope), it must stay inside a message's 8 KiB sealed token. */
export const MAX_REPO_TOKEN_BUNDLE_CHARS = 5_500;

const SHA = COMMIT_SHA_PATTERN;

export const BundledSubmoduleSchema = z.strictObject({
    /** The submodule's path from the repository root, normalized (recipe normalizeSubmodulePath). */
    path: z.string().min(1).max(512),
    /** owner/name of the submodule's repository, from the URL .gitmodules gives that path at the setup commit (a pull request changes only the pins). */
    fullName: z.string().min(3).max(512),
    /** A download token for that repository only. */
    token: z.string().min(1).max(4096),
    /** The commit the gitlink pins, by the repository commit it was read at (the claim's commit picks one). */
    pins: z.record(z.string().regex(SHA), z.string().regex(SHA)),
});
export type BundledSubmodule = z.infer<typeof BundledSubmoduleSchema>;

export const RepoTokenBundleSchema = z.strictObject({
    token: z.string().min(1).max(4096),
    submodules: z.array(BundledSubmoduleSchema).min(1).max(MAX_BUNDLED_SUBMODULES),
});
export type RepoTokenBundle = z.infer<typeof RepoTokenBundleSchema>;

/** The text the product seals: the plain token when there is no submodule, else the bundle. */
export function bundleRepoToken(token: string, submodules: readonly BundledSubmodule[]): string {
    if (submodules.length === 0) return token;
    const bundle = RepoTokenBundleSchema.parse({ token, submodules });
    const text = `${REPO_TOKEN_BUNDLE_PREFIX}${Buffer.from(JSON.stringify(bundle), 'utf8').toString('base64url')}`;
    if (text.length > MAX_REPO_TOKEN_BUNDLE_CHARS) throw new Error(`the recipe's submodules do not fit in one claim's token (${text.length} characters, at most ${MAX_REPO_TOKEN_BUNDLE_CHARS})`);
    return text;
}

/** An opened repository token: the plain token, or the bundle's parts. Throws on a bundle it cannot read. */
export function openRepoToken(opened: string): { token: string; submodules: BundledSubmodule[] } {
    if (!opened.startsWith(REPO_TOKEN_BUNDLE_PREFIX)) return { token: opened, submodules: [] };
    const json = Buffer.from(opened.slice(REPO_TOKEN_BUNDLE_PREFIX.length), 'base64url').toString('utf8');
    const parsed = RepoTokenBundleSchema.safeParse(JSON.parse(json));
    if (!parsed.success) throw new Error('repository token bundle: malformed');
    return { token: parsed.data.token, submodules: parsed.data.submodules };
}

/**
 * The submodules of one claim at `commit`: each path's entry whose pins name that commit, with the gitlink it pins. A path with
 * no entry for the commit is in `unpinned` (the product did not read that commit, or the path is no submodule there).
 */
export function submodulesAtCommit(
    submodules: readonly BundledSubmodule[],
    commit: string,
): { fetch: Array<{ path: string; fullName: string; sha: string; token: string }>; unpinned: string[]; unused: string[] } {
    const fetch: Array<{ path: string; fullName: string; sha: string; token: string }> = [];
    const unused: string[] = [];
    const paths = new Set<string>();
    for (const s of submodules) {
        paths.add(s.path);
        const sha = s.pins[commit];
        if (sha && !fetch.some((f) => f.path === s.path)) fetch.push({ path: s.path, fullName: s.fullName, sha, token: s.token });
        else unused.push(s.token);
    }
    const unpinned = [...paths].filter((p) => !fetch.some((f) => f.path === p));
    return { fetch, unpinned, unused };
}
