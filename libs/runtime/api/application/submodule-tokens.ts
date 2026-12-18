import { ServiceUnavailableException } from '@nestjs/common';

import { bundleRepoToken, type BundledSubmodule } from '@libs/runtime/contracts/repo-token-bundle';
import { recipeOutsideRepository, RUNTIME_RECIPE_MAX_BYTES, RUNTIME_RECIPE_PATHS } from '@libs/runtime/contracts/runtime-commands';
import { normalizeSubmodulePath, parseRecipe } from '@libs/runtime/protocol/recipe';
import { servingSetup } from '@libs/runtime/run/environment-setup';
import { RepositoryAccessRefusedError, type OrgTeam, type RepoCheckout, type RuntimeEnvironmentSetupReader, type RuntimeGitPort, type RuntimeRepoTokenIssuer } from '../domain/ports';

export type { RepoCheckout };

// The git submodules a recipe lists (recipe `submodules`), resolved for the commits one download token will fetch: each path's
// repository from the URL .gitmodules gives it at that commit (its `update` setting is ignored: the recipe's list decides), the
// commit its gitlink pins there, and a download token for that repository only. The repository's own token and these go
// sealed together (contracts/repo-token-bundle.ts); the worker hands the cell the ones of the claim's commit.

type Repo = OrgTeam & { repositoryId: string; repositoryName: string };
type Git = Pick<RuntimeGitPort, 'readFileAtCommit' | 'readSubmoduleAtCommit'>;

const SHA = /^[0-9a-f]{40}$/;
const GITMODULES_MAX_BYTES = 64 * 1024;

/** A setup or Run cannot get a submodule it needs: the message says which and why; no retry changes it. */
export class SubmoduleUnavailableError extends ServiceUnavailableException {
    constructor(message: string) {
        super(message, { cause: new RepositoryAccessRefusedError('repository_unreachable', message) });
    }
}

/**
 * The `path` -> `url` entries of a .gitmodules file (git-config syntax: `[submodule "name"]` sections with `path` and `url`).
 * Paths normalized as the recipe's; a section without both is skipped; the last section for a path wins, as in git.
 */
export function gitmodulesUrls(text: string): Map<string, string> {
    const out = new Map<string, string>();
    let current: { path?: string; url?: string } | undefined;
    const flush = () => {
        if (current?.path && current.url) out.set(normalizeSubmodulePath(current.path), current.url);
    };
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#') || line.startsWith(';')) continue;
        if (line.startsWith('[')) {
            flush();
            current = /^\[\s*submodule\s+"[^"]*"\s*\]$/i.test(line) ? {} : undefined;
            continue;
        }
        if (!current) continue;
        const m = /^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$/.exec(line);
        if (!m) continue;
        let value = m[2].replace(/\s+[#;].*$/, '').trim();
        if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
        const key = m[1].toLowerCase();
        if (key === 'path') current.path = value;
        else if (key === 'url') current.url = value;
    }
    flush();
    return out;
}

/**
 * owner/name of the GitHub repository a submodule URL names, resolved like git against the superproject's own repository for a
 * relative URL (`../commons.git`). Undefined for another host or a URL it cannot read: only github.com is served.
 */
export function submoduleRepositoryOf(url: string, superproject: string): string | undefined {
    const strip = (p: string) => p.replace(/\/+$/, '').replace(/\.git$/, '');
    let path: string | undefined;
    if (url.startsWith('./') || url.startsWith('../')) {
        const parts = superproject.split('/');
        for (const seg of url.split('/')) {
            if (seg === '' || seg === '.') continue;
            if (seg === '..') parts.pop();
            else parts.push(seg);
        }
        path = parts.join('/');
    } else {
        const scp = /^(?:[A-Za-z0-9._-]+@)?github\.com:(.+)$/.exec(url);
        if (scp) path = scp[1];
        else {
            if (!URL.canParse(url)) return undefined;
            const u = new URL(url);
            if (!['https:', 'http:', 'ssh:', 'git:'].includes(u.protocol) || u.hostname.toLowerCase() !== 'github.com') return undefined;
            path = decodeURIComponent(u.pathname.replace(/^\/+/, ''));
        }
    }
    const full = strip(path ?? '');
    return /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(full) && !full.split('/').some((s) => s === '.' || s === '..') ? full : undefined;
}

/** The submodule paths the recipe booted at `commit` lists: the one passed, the environment's when it is not the repository's, else the committed one. */
async function submodulePathsAt(git: Git, repo: Repo, commit: string, checkout: RepoCheckout): Promise<string[]> {
    if (checkout.submodules) return checkout.submodules.map(normalizeSubmodulePath);
    const r = checkout.setup?.recipe;
    if (r?.state === 'found' && r.content && recipeOutsideRepository(r.origin as Parameters<typeof recipeOutsideRepository>[0])) {
        const parsed = parseRecipe(r.content);
        return parsed.ok ? (parsed.recipe.submodules ?? []) : [];
    }
    for (const path of RUNTIME_RECIPE_PATHS) {
        const content = await git.readFileAtCommit({ ...repo, path, sha: commit, maxBytes: RUNTIME_RECIPE_MAX_BYTES });
        if (content === null || content === 'unsupported_platform') continue;
        const parsed = parseRecipe(content);
        return parsed.ok ? (parsed.recipe.submodules ?? []) : [];
    }
    return [];
}

/**
 * Each listed submodule at each commit: its repository and the commit it pins. Throws a SubmoduleUnavailableError naming the path
 * when .gitmodules has no URL for it, the URL is not a github.com repository, or the path is no submodule at that commit: a
 * setup never goes on with the directory empty.
 */
export async function resolveSubmodules(git: Git, repo: Repo, checkout: RepoCheckout): Promise<Array<{ path: string; fullName: string; pins: Record<string, string> }>> {
    const byTarget = new Map<string, { path: string; fullName: string; pins: Record<string, string> }>();
    for (const commit of new Set(checkout.commits)) {
        if (!SHA.test(commit)) continue;
        const paths = await submodulePathsAt(git, repo, commit, checkout);
        if (!paths.length) continue;
        if (!git.readSubmoduleAtCommit) throw new SubmoduleUnavailableError('The recipe lists submodules, which this Git platform cannot serve to the Runtime yet');
        const text = await git.readFileAtCommit({ ...repo, path: '.gitmodules', sha: commit, maxBytes: GITMODULES_MAX_BYTES });
        if (text === 'unsupported_platform') throw new SubmoduleUnavailableError('The recipe lists submodules, which this Git platform cannot serve to the Runtime yet');
        const urls = gitmodulesUrls(text ?? '');
        for (const path of paths) {
            const url = urls.get(path);
            if (!url) throw new SubmoduleUnavailableError(`The recipe lists the submodule ${path}, which .gitmodules does not declare at ${commit.slice(0, 12)}`);
            const fullName = submoduleRepositoryOf(url, repo.repositoryName);
            if (!fullName) throw new SubmoduleUnavailableError(`The submodule ${path} points to ${url}, which is not a github.com repository the Runtime can fetch`);
            const pin = await git.readSubmoduleAtCommit({ ...repo, path, sha: commit });
            if (pin === 'unsupported_platform') throw new SubmoduleUnavailableError('The recipe lists submodules, which this Git platform cannot serve to the Runtime yet');
            if (!pin) throw new SubmoduleUnavailableError(`The recipe lists the submodule ${path}, which is not a submodule at ${commit.slice(0, 12)}`);
            const key = `${path}\0${fullName.toLowerCase()}`;
            const entry = byTarget.get(key) ?? { path, fullName, pins: {} };
            entry.pins[commit] = pin.sha;
            byTarget.set(key, entry);
        }
    }
    return [...byTarget.values()];
}

/**
 * The repository token issuer, with submodules: `issue` as before, and with `checkout` the repository's token bundled with one
 * token per submodule repository the recipe lists (nothing more when it lists none). Every call site that mints a token for a
 * claim passes the commits it will fetch, so a setup, a Run, a suite shard, env_up and a preview boot the same code.
 */
export class SubmoduleAwareRepoTokenIssuer implements RuntimeRepoTokenIssuer {
    constructor(
        private readonly base: RuntimeRepoTokenIssuer,
        private readonly git: Git,
        private readonly setups?: Pick<RuntimeEnvironmentSetupReader, 'get'>,
    ) {}

    issueForSubmodule(input: Repo & { fullName: string; path: string }): Promise<string> {
        if (!this.base.issueForSubmodule) throw new SubmoduleUnavailableError('This deployment cannot issue submodule download tokens');
        return this.base.issueForSubmodule(input);
    }

    async issue(input: Repo & { checkout?: RepoCheckout }): Promise<string> {
        const { checkout, ...repo } = input;
        const token = await this.base.issue(repo);
        if (!checkout) return token;
        const setup = checkout.setup !== undefined || !checkout.environmentId || !this.setups ? checkout.setup : servingSetup(await this.setups.get(repo.organizationId, checkout.environmentId));
        const subs = await resolveSubmodules(this.git, repo, { ...checkout, setup });
        if (!subs.length) return token;
        const bundled: BundledSubmodule[] = [];
        const issueFor = this.base.issueForSubmodule?.bind(this.base);
        if (!issueFor) throw new SubmoduleUnavailableError('The recipe lists submodules, and this deployment cannot issue their download tokens');
        for (const s of subs) bundled.push({ ...s, token: await issueFor({ ...repo, fullName: s.fullName, path: s.path }) });
        return bundleRepoToken(token, bundled);
    }
}
