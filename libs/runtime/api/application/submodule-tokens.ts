import { ServiceUnavailableException } from '@nestjs/common';

import { bundleRepoToken, type BundledSubmodule } from '@libs/runtime/contracts/repo-token-bundle';
import { createLogger } from '@libs/core/log/logger';
import { RUNTIME_RECIPE_MAX_BYTES, RUNTIME_RECIPE_PATHS } from '@libs/runtime/contracts/runtime-commands';
import { normalizeSubmodulePath, parseRecipe } from '@libs/runtime/protocol/recipe';
import { servingSetup } from '@libs/runtime/run/environment-setup';
import { RepositoryAccessRefusedError, type OrgTeam, type RepoCheckout, type RuntimeEnvironmentSetupReader, type RuntimeGitPort, type RuntimeRepoTokenIssuer } from '../domain/ports';
import { COMMIT_SHA_PATTERN } from '@libs/runtime/contracts/commit-sha';

export type { RepoCheckout };

// The git submodules a recipe lists (recipe `submodules`), resolved for the commits one download token will fetch. Submodule
// repositories come from the setup commit (the environment's setup on the default branch, as the recipe PR Runs boot with):
// its recipe lists the paths and its .gitmodules gives each path's URL (the `update` setting is ignored: the recipe's list
// decides). A pull request changes only the commit a submodule points to: at each commit only the gitlink's pin is read.
// Each repository gets a download token for it only; the repository's own token and these go sealed together
// (contracts/repo-token-bundle.ts), and the worker hands the cell the ones of the claim's commit.

type Repo = OrgTeam & { repositoryId: string; repositoryName: string };

const logger = createLogger('SubmoduleTokens');
type Git = Pick<RuntimeGitPort, 'readFileAtCommit' | 'readSubmoduleAtCommit'>;

const SHA = COMMIT_SHA_PATTERN;
const GITMODULES_MAX_BYTES = 64 * 1024;
/** How many claims' tokens are asked for at once: each is a token per repository, and GitHub limits concurrent requests. */
const TOKENS_AT_ONCE = 5;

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

/** The submodule paths a recipe text lists; none for a text that does not parse. */
function listedIn(content: string): string[] {
    const parsed = parseRecipe(content);
    return parsed.ok ? (parsed.recipe.submodules ?? []).map(normalizeSubmodulePath) : [];
}

/** The submodule paths of the recipe committed at `commit`; none when it has none. */
async function committedSubmodules(git: Git, repo: Repo, commit: string): Promise<string[]> {
    for (const path of RUNTIME_RECIPE_PATHS) {
        const content = await git.readFileAtCommit({ ...repo, path, sha: commit, maxBytes: RUNTIME_RECIPE_MAX_BYTES });
        if (content === null || content === 'unsupported_platform') continue;
        return listedIn(content);
    }
    return [];
}

/**
 * The submodule paths the environment boots with: the ones the caller passed, else the setup's recipe (the one PR Runs boot
 * with, read on the default branch at the setup commit), else the recipe committed at the setup commit. Never a recipe a
 * pull request commit carries.
 */
async function submodulePathsAtSetup(git: Git, repo: Repo, setupSha: string, checkout: RepoCheckout): Promise<string[]> {
    if (checkout.submodules) return checkout.submodules.map(normalizeSubmodulePath);
    const r = checkout.setup?.recipe;
    if (r?.state === 'found' && r.content) return listedIn(r.content);
    return committedSubmodules(git, repo, setupSha);
}

/**
 * Whether a checkout with no setup commit lists submodules (only to say why none is fetched): the paths the caller passed, else
 * the setup's recipe, as submodulePathsAtSetup reads them. No recipe a checkout commit carries is read.
 */
function listsSubmodulesWithoutSetup(checkout: RepoCheckout): boolean {
    if (checkout.submodules) return checkout.submodules.length > 0;
    const r = checkout.setup?.recipe;
    return r?.state === 'found' && !!r.content && listedIn(r.content).length > 0;
}

/** A setup names a setup commit only once it is active: a first setup still pending or blocked does not. A setup that carries no state is the caller's. */
export function activeSetupOf<T extends { state?: string }>(setup: T | null | undefined): T | null | undefined {
    return setup && setup.state !== undefined && setup.state !== 'active' ? null : setup;
}

const UNSUPPORTED = 'The recipe lists submodules, which this Git platform cannot serve to the Runtime yet';

/**
 * Each submodule the environment boots with, its repository and the commit it pins at each checkout commit.
 *
 * The setup commit decides which paths are submodules and which repository each one is (`checkout.setup.sha`: the commit
 * the environment was set up at, on the default branch). Every other commit (a Run's base, a pull request's head) only
 * moves the commit a submodule points to: a path that commit adds is not fetched; a path it no longer has, or points to
 * another repository (or to none .gitmodules names on github.com), gets no pin for that commit, so that side boots without
 * it (`submodule_unavailable`), and nothing is issued for the other repository. Without a setup commit nothing is resolved,
 * and a list the caller passes or the setup's recipe gives fails saying so.
 *
 * Throws a SubmoduleUnavailableError naming the path when .gitmodules at the setup commit has no URL for it, the URL is not
 * a github.com repository, or the path is no submodule at the setup commit: a setup never goes on with the directory empty.
 */
export async function resolveSubmodules(git: Git, repo: Repo, checkout: RepoCheckout): Promise<Array<{ path: string; fullName: string; pins: Record<string, string> }>> {
    const commits = [...new Set(checkout.commits)].filter((c) => SHA.test(c));
    if (!commits.length) return [];
    const setupSha = checkout.setup?.sha && SHA.test(checkout.setup.sha) ? checkout.setup.sha : undefined;
    if (!setupSha) {
        if (listsSubmodulesWithoutSetup(checkout)) {
            throw new SubmoduleUnavailableError('The recipe lists submodules, and the environment has no setup on the default branch to read their repositories from: set the environment up, then retry');
        }
        return [];
    }
    const paths = await submodulePathsAtSetup(git, repo, setupSha, checkout);
    if (!paths.length) return [];
    if (!git.readSubmoduleAtCommit) throw new SubmoduleUnavailableError(UNSUPPORTED);
    const urlsAt = async (sha: string) => {
        const text = await git.readFileAtCommit({ ...repo, path: '.gitmodules', sha, maxBytes: GITMODULES_MAX_BYTES });
        if (text === 'unsupported_platform') throw new SubmoduleUnavailableError(UNSUPPORTED);
        return gitmodulesUrls(text ?? '');
    };
    const setupUrls = await urlsAt(setupSha);
    const targets = paths.map((path) => {
        const url = setupUrls.get(path);
        if (!url) throw new SubmoduleUnavailableError(`The recipe lists the submodule ${path}, which .gitmodules does not declare at ${setupSha.slice(0, 12)}`);
        const fullName = submoduleRepositoryOf(url, repo.repositoryName);
        if (!fullName) throw new SubmoduleUnavailableError(`The submodule ${path} points to ${url}, which is not a github.com repository the Runtime can fetch`);
        return { path, fullName, pins: {} as Record<string, string> };
    });
    for (const commit of commits) {
        const [urls, pins] = await Promise.all([
            commit === setupSha ? setupUrls : urlsAt(commit),
            Promise.all(targets.map((t) => git.readSubmoduleAtCommit!({ ...repo, path: t.path, sha: commit }))),
        ]);
        for (const [i, t] of targets.entries()) {
            const pin = pins[i];
            if (pin === 'unsupported_platform') throw new SubmoduleUnavailableError(UNSUPPORTED);
            if (!pin) {
                if (commit === setupSha) throw new SubmoduleUnavailableError(`The recipe lists the submodule ${t.path}, which is not a submodule at ${commit.slice(0, 12)}`);
                // This commit no longer has it: nothing to fetch there.
                continue;
            }
            const url = urls.get(t.path);
            const at = url ? submoduleRepositoryOf(url, repo.repositoryName) : undefined;
            if (at?.toLowerCase() !== t.fullName.toLowerCase()) {
                // Its repository is the setup commit's; this commit names another one: no pin here, as for a path it no longer has.
                logger.warn({
                    message: `The submodule ${t.path} names another repository at ${commit.slice(0, 12)} than at the setup commit ${setupSha.slice(0, 12)}: not fetched for that commit`,
                    context: 'SubmoduleTokens',
                    metadata: { organizationId: repo.organizationId, repositoryId: repo.repositoryId, path: t.path, commit, setupSha },
                });
                continue;
            }
            t.pins[commit] = pin.sha;
        }
    }
    return targets.filter((t) => Object.keys(t.pins).length > 0);
}

/**
 * The repository token issuer, with submodules: `issue` as before, and with `checkout` the repository's token bundled with one
 * token per submodule repository the setup commit's recipe lists (nothing more when it lists none). Every call site that mints
 * a token for a claim passes the commits it will fetch and the setup (or the environment whose serving setup decides), so a
 * setup, a Run, a suite shard, env_up and a preview boot the same code.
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

    /** The environment's serving setup, only once one is active: a first setup still pending or blocked names no setup commit yet. */
    private async servingOf(organizationId: string, environmentId: string): Promise<RepoCheckout['setup']> {
        return activeSetupOf(servingSetup(await this.setups!.get(organizationId, environmentId))) ?? null;
    }

    async issue(input: Repo & { checkout?: RepoCheckout }): Promise<string> {
        const { checkout, ...repo } = input;
        const token = await this.base.issue(repo);
        return this.bundle(repo, token, await this.submodulesOf(repo, checkout));
    }

    /**
     * The tokens of a suite's claims. The commits are the same for all of them, so their submodules are resolved once; each claim
     * still gets tokens of its own (the cell revokes them after its download). One after the other, resolving again each time, 13
     * tokens of a repository with three submodules held every suite request about 45 s (prod 2026-12-22).
     */
    async issueMany(input: Repo & { checkout?: RepoCheckout }, count: number): Promise<string[]> {
        const { checkout, ...repo } = input;
        const subs = await this.submodulesOf(repo, checkout);
        const out: string[] = [];
        for (let at = 0; at < count; at += TOKENS_AT_ONCE) {
            out.push(...(await Promise.all(Array.from({ length: Math.min(TOKENS_AT_ONCE, count - at) }, async () => this.bundle(repo, await this.base.issue(repo), subs)))));
        }
        return out;
    }

    private async submodulesOf(repo: Repo, checkout: RepoCheckout | undefined): ReturnType<typeof resolveSubmodules> {
        if (!checkout) return [];
        // A setup record a caller passes (a suite's serving setup) counts only once active, as the one read for `environmentId`.
        const setup = checkout.setup !== undefined || !checkout.environmentId || !this.setups ? activeSetupOf(checkout.setup) : await this.servingOf(repo.organizationId, checkout.environmentId);
        return resolveSubmodules(this.git, repo, { ...checkout, setup });
    }

    private async bundle(repo: Repo, token: string, subs: Awaited<ReturnType<typeof resolveSubmodules>>): Promise<string> {
        if (!subs.length) return token;
        const issueFor = this.base.issueForSubmodule?.bind(this.base);
        if (!issueFor) throw new SubmoduleUnavailableError('The recipe lists submodules, and this deployment cannot issue their download tokens');
        const bundled: BundledSubmodule[] = await Promise.all(subs.map(async (s) => ({ ...s, token: await issueFor({ ...repo, fullName: s.fullName, path: s.path }) })));
        return bundleRepoToken(token, bundled);
    }
}
