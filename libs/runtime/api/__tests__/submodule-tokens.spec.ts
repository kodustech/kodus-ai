import { openRepoToken } from '@libs/runtime/contracts/repo-token-bundle';

import { gitmodulesUrls, resolveSubmodules, SubmoduleAwareRepoTokenIssuer, submoduleRepositoryOf, SubmoduleUnavailableError } from '../application/submodule-tokens';

const ORG = { organizationId: 'org-a', teamId: 'team-a' };
const REPO = { ...ORG, repositoryId: 'repo-1', repositoryName: 'acme/verse' };
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const PIN = '6'.repeat(40);

const GITMODULES = `
[submodule "legacy/app/packages/commons"]
	path = legacy/app/packages/commons
	url = git@github.com:acme/commons.git
	update = none
[submodule "docs"]
	path = docs
	url = https://gitlab.com/acme/docs.git
`;

const RECIPE = 'version: 1\nsubmodules: [./legacy/app/packages/commons/]\nservices:\n  compose:\n    files: [docker-compose.yml]\n';

function git(files: Record<string, string | null> = { '.gitmodules': GITMODULES, '.kodus/workspace.yaml': RECIPE }, pins: Record<string, string | null> = { 'legacy/app/packages/commons': PIN }) {
    return {
        readFileAtCommit: jest.fn(async (input: { path: string }) => files[input.path] ?? null),
        readSubmoduleAtCommit: jest.fn(async (input: { path: string }) => (pins[input.path] ? { sha: pins[input.path]! } : null)),
    };
}

describe('gitmodulesUrls', () => {
    it('reads each path and its url, ignoring update and other keys', () => {
        expect([...gitmodulesUrls(GITMODULES)]).toEqual([
            ['legacy/app/packages/commons', 'git@github.com:acme/commons.git'],
            ['docs', 'https://gitlab.com/acme/docs.git'],
        ]);
    });
});

describe('submoduleRepositoryOf', () => {
    it.each([
        ['git@github.com:acme/commons.git', 'acme/commons'],
        ['https://github.com/acme/commons', 'acme/commons'],
        ['https://github.com/acme/commons.git/', 'acme/commons'],
        ['ssh://git@github.com/acme/commons.git', 'acme/commons'],
        ['../commons.git', 'acme/commons'],
        ['../../other/commons', 'other/commons'],
        ['../../../commons', undefined],
        ['https://gitlab.com/acme/commons.git', undefined],
        ['https://github.com/acme/../x', undefined],
        ['not a url', undefined],
    ])('%s -> %s', (url, want) => {
        expect(submoduleRepositoryOf(url, 'acme/verse')).toBe(want);
    });
});

describe('resolveSubmodules', () => {
    it('reads the recipe committed at the setup commit, the URL .gitmodules gives the path (update = none does not stop it) and the pin at each commit', async () => {
        const g = git();
        await expect(resolveSubmodules(g, REPO, { commits: [BASE, HEAD], setup: { sha: BASE } })).resolves.toEqual([{ path: 'legacy/app/packages/commons', fullName: 'acme/commons', pins: { [BASE]: PIN, [HEAD]: PIN } }]);
    });

    it('pins a SHA-256 submodule by its 64-character commit, at a 64-character commit', async () => {
        const [head, pin] = ['a'.repeat(64), '6'.repeat(64)];
        const g = git(undefined, { 'legacy/app/packages/commons': pin });
        await expect(resolveSubmodules(g, REPO, { commits: [head], setup: { sha: head } })).resolves.toEqual([{ path: 'legacy/app/packages/commons', fullName: 'acme/commons', pins: { [head]: pin } }]);
    });

    it('takes the environment recipe when it is not the repository one, and lists nothing for a recipe without submodules', async () => {
        const g = git({ '.gitmodules': GITMODULES });
        const setup = { sha: HEAD, recipe: { state: 'found', content: RECIPE, origin: 'authored' } };
        await expect(resolveSubmodules(g, REPO, { commits: [HEAD], setup })).resolves.toHaveLength(1);
        await expect(resolveSubmodules(git({ '.kodus/workspace.yaml': 'version: 1\nservices:\n  compose:\n    files: [docker-compose.yml]\n' }), REPO, { commits: [HEAD], setup: { sha: HEAD } })).resolves.toEqual([]);
    });

    it('fails naming the path when .gitmodules does not declare it, it is no github.com repository, or it is no submodule there', async () => {
        await expect(resolveSubmodules(git({ '.gitmodules': '' }), REPO, { commits: [HEAD], setup: { sha: HEAD }, submodules: ['legacy/app/packages/commons'] })).rejects.toThrow(/legacy\/app\/packages\/commons, which \.gitmodules does not declare/);
        await expect(resolveSubmodules(git(), REPO, { commits: [HEAD], setup: { sha: HEAD }, submodules: ['docs'] })).rejects.toThrow(/docs points to https:\/\/gitlab.com/);
        await expect(resolveSubmodules(git(undefined, {}), REPO, { commits: [HEAD], setup: { sha: HEAD }, submodules: ['legacy/app/packages/commons'] })).rejects.toBeInstanceOf(SubmoduleUnavailableError);
    });
});

describe('SubmoduleAwareRepoTokenIssuer', () => {
    const base = () => ({
        issue: jest.fn(async () => 'ghs_repo'),
        issueForSubmodule: jest.fn(async () => 'ghs_commons'),
    });

    it('issues the repository token alone without a checkout, or when the recipe lists no submodule', async () => {
        const b = base();
        const issuer = new SubmoduleAwareRepoTokenIssuer(b, git({}));
        await expect(issuer.issue(REPO)).resolves.toBe('ghs_repo');
        await expect(issuer.issue({ ...REPO, checkout: { commits: [HEAD] } })).resolves.toBe('ghs_repo');
        expect(b.issueForSubmodule).not.toHaveBeenCalled();
    });

    it('bundles a token for each submodule repository, pinned at the checkout commits', async () => {
        const b = base();
        const token = await new SubmoduleAwareRepoTokenIssuer(b, git()).issue({ ...REPO, checkout: { commits: [HEAD], setup: { sha: HEAD } } });
        expect(openRepoToken(token)).toEqual({ token: 'ghs_repo', submodules: [{ path: 'legacy/app/packages/commons', fullName: 'acme/commons', token: 'ghs_commons', pins: { [HEAD]: PIN } }] });
        expect(b.issueForSubmodule).toHaveBeenCalledWith({ ...REPO, fullName: 'acme/commons', path: 'legacy/app/packages/commons' });
    });

    it('reads the serving setup of the environment the checkout names', async () => {
        const setups = { get: jest.fn(async () => ({ state: 'active', sha: HEAD, recipe: { state: 'found', content: RECIPE, origin: 'authored' } }) as never) };
        const token = await new SubmoduleAwareRepoTokenIssuer(base(), git({ '.gitmodules': GITMODULES }), setups).issue({ ...REPO, checkout: { commits: [HEAD], environmentId: 'env-1' } });
        expect(setups.get).toHaveBeenCalledWith('org-a', 'env-1');
        expect(openRepoToken(token).submodules).toHaveLength(1);
    });

    it('fails, never issuing a token without the submodule, when the App cannot reach its repository', async () => {
        const b = base();
        b.issueForSubmodule.mockRejectedValueOnce(new SubmoduleUnavailableError('Cannot fetch the submodule legacy/app/packages/commons (acme/commons): add it to the App installation'));
        await expect(new SubmoduleAwareRepoTokenIssuer(b, git()).issue({ ...REPO, checkout: { commits: [HEAD], setup: { sha: HEAD } } })).rejects.toThrow(/acme\/commons/);
    });
});

// prod 2026-12-22: a suite's 13 tokens were made one after the other, each reading the same submodules again: about 45 s before any host.
describe('the tokens of a suite', () => {
    const world = () => {
        let n = 0;
        let now = 0;
        const seen = { most: 0 };
        const slow = <T>(value: T) => new Promise<T>((done) => { seen.most = Math.max(seen.most, ++now); setTimeout(() => { now--; done(value); }, 2); });
        const b = { issue: jest.fn(async () => slow(`ghs_${++n}`)), issueForSubmodule: jest.fn(async () => slow(`ghs_sub_${++n}`)) };
        return { b, seen };
    };
    const checkout = { commits: [BASE, HEAD], setup: { sha: BASE } };

    it('gives each claim tokens of its own and reads the submodules once', async () => {
        const { b } = world();
        const g = git();
        const tokens = await new SubmoduleAwareRepoTokenIssuer(b, g).issueMany({ ...REPO, checkout }, 13);
        const opened = tokens.map((t) => openRepoToken(t));
        expect(new Set(opened.map((o) => o.token)).size).toBe(13);
        expect(new Set(opened.flatMap((o) => o.submodules.map((s) => s.token))).size).toBe(13);
        expect(opened.every((o) => o.submodules[0].pins[HEAD] === PIN && o.submodules[0].pins[BASE] === PIN)).toBe(true);
        expect(g.readSubmoduleAtCommit).toHaveBeenCalledTimes(2);
    });

    it('asks for several at once, never all of them', async () => {
        const { b, seen } = world();
        await new SubmoduleAwareRepoTokenIssuer(b, git()).issueMany({ ...REPO, checkout }, 13);
        expect(seen.most).toBeGreaterThan(1);
        expect(seen.most).toBeLessThanOrEqual(5);
    });

    it('fails as one token does when the App cannot reach a submodule', async () => {
        const { b } = world();
        b.issueForSubmodule.mockRejectedValue(new Error('no access'));
        await expect(new SubmoduleAwareRepoTokenIssuer(b, git()).issueMany({ ...REPO, checkout }, 3)).rejects.toThrow('no access');
    });
});

describe("a submodule's repository is read from the setup commit; a pull request changes only its pin", () => {
    const SETUP_SHA = 'c'.repeat(40);
    const PR_PIN = '7'.repeat(40);
    const COMMONS = 'legacy/app/packages/commons';
    const OTHER_GITMODULES = `[submodule "commons"]\n\tpath = ${COMMONS}\n\turl = https://github.com/acme/elsewhere.git\n`;
    const EXTRA_GITMODULES = `${GITMODULES}[submodule "extra"]\n\tpath = vendor/extra\n\turl = https://github.com/acme/extra.git\n`;
    const EXTRA_RECIPE = 'version: 1\nsubmodules: [legacy/app/packages/commons, vendor/extra]\nservices:\n  compose:\n    files: [docker-compose.yml]\n';

    /** Files and gitlinks by commit, so each commit can differ. */
    function gitAt(files: Record<string, Record<string, string>>, pins: Record<string, Record<string, string>>) {
        return {
            readFileAtCommit: jest.fn(async (input: { path: string; sha: string }) => files[input.sha]?.[input.path] ?? null),
            readSubmoduleAtCommit: jest.fn(async (input: { path: string; sha: string }) => (pins[input.sha]?.[input.path] ? { sha: pins[input.sha][input.path] } : null)),
        };
    }
    const setupCommit = { '.gitmodules': GITMODULES, '.kodus/workspace.yaml': RECIPE };
    /** The environment's serving setup: the committed recipe, read at the setup commit on the default branch. */
    const servingSetup = () => ({ get: jest.fn(async () => ({ state: 'active', sha: SETUP_SHA, recipe: { state: 'found', content: RECIPE } }) as never) });
    const base = () => ({ issue: jest.fn(async () => 'ghs_repo'), issueForSubmodule: jest.fn(async (input: { fullName: string }) => `ghs_${input.fullName}`) });
    const runSide = (sha: string) => ({ ...REPO, checkout: { commits: [sha], environmentId: 'env-1' } });

    it('a pull request that points a submodule path to another repository ends that side without the submodule, and the base side still gets its pin', async () => {
        const g = gitAt({ [SETUP_SHA]: setupCommit, [HEAD]: { '.gitmodules': OTHER_GITMODULES, '.kodus/workspace.yaml': RECIPE } }, { [SETUP_SHA]: { [COMMONS]: PIN }, [HEAD]: { [COMMONS]: PR_PIN } });
        const b = base();
        await expect(new SubmoduleAwareRepoTokenIssuer(b, g, servingSetup()).issue(runSide(HEAD))).resolves.toBe('ghs_repo');
        const both = await new SubmoduleAwareRepoTokenIssuer(b, g, servingSetup()).issue({ ...REPO, checkout: { commits: [SETUP_SHA, HEAD], environmentId: 'env-1' } });
        expect(openRepoToken(both).submodules).toEqual([{ path: COMMONS, fullName: 'acme/commons', token: 'ghs_acme/commons', pins: { [SETUP_SHA]: PIN } }]);
        expect(b.issueForSubmodule).not.toHaveBeenCalledWith(expect.objectContaining({ fullName: 'acme/elsewhere' }));
    });

    it('a pull request whose .gitmodules drops the URL or names no github.com repository records no pin on its side', async () => {
        for (const gitmodules of ['', `[submodule "commons"]\n\tpath = ${COMMONS}\n\turl = https://gitlab.com/acme/commons.git\n`]) {
            const g = gitAt({ [SETUP_SHA]: setupCommit, [HEAD]: { '.gitmodules': gitmodules, '.kodus/workspace.yaml': RECIPE } }, { [SETUP_SHA]: { [COMMONS]: PIN }, [HEAD]: { [COMMONS]: PR_PIN } });
            await expect(resolveSubmodules(g, REPO, { commits: [SETUP_SHA, HEAD], setup: { sha: SETUP_SHA } })).resolves.toEqual([{ path: COMMONS, fullName: 'acme/commons', pins: { [SETUP_SHA]: PIN } }]);
        }
    });

    it('a pull request that adds a submodule path and lists it in the recipe gets no token for it', async () => {
        const g = gitAt({ [SETUP_SHA]: setupCommit, [HEAD]: { '.gitmodules': EXTRA_GITMODULES, '.kodus/workspace.yaml': EXTRA_RECIPE } }, { [SETUP_SHA]: { [COMMONS]: PIN }, [HEAD]: { [COMMONS]: PIN, 'vendor/extra': PR_PIN } });
        const b = base();
        const token = await new SubmoduleAwareRepoTokenIssuer(b, g, servingSetup()).issue(runSide(HEAD));
        expect(openRepoToken(token).submodules).toEqual([{ path: COMMONS, fullName: 'acme/commons', token: 'ghs_acme/commons', pins: { [HEAD]: PIN } }]);
        expect(b.issueForSubmodule).not.toHaveBeenCalledWith(expect.objectContaining({ fullName: 'acme/extra' }));
    });

    it('a pull request that only moves the pin fetches the new commit from the setup commit repository', async () => {
        const g = gitAt({ [SETUP_SHA]: setupCommit, [HEAD]: setupCommit }, { [SETUP_SHA]: { [COMMONS]: PIN }, [HEAD]: { [COMMONS]: PR_PIN } });
        const token = await new SubmoduleAwareRepoTokenIssuer(base(), g, servingSetup()).issue(runSide(HEAD));
        expect(openRepoToken(token).submodules).toEqual([{ path: COMMONS, fullName: 'acme/commons', token: 'ghs_acme/commons', pins: { [HEAD]: PR_PIN } }]);
        // The repository is read from the setup commit's .gitmodules.
        expect(g.readFileAtCommit).toHaveBeenCalledWith(expect.objectContaining({ path: '.gitmodules', sha: SETUP_SHA }));
    });

    it('a pull request that removes the submodule needs no submodule token on its side', async () => {
        const g = gitAt({ [SETUP_SHA]: setupCommit, [HEAD]: { '.kodus/workspace.yaml': RECIPE } }, { [SETUP_SHA]: { [COMMONS]: PIN } });
        const b = base();
        await expect(new SubmoduleAwareRepoTokenIssuer(b, g, servingSetup()).issue(runSide(HEAD))).resolves.toBe('ghs_repo');
        expect(b.issueForSubmodule).not.toHaveBeenCalled();
    });

    it('without a setup commit no submodule token is issued, and a list the caller passes fails saying why', async () => {
        const g = gitAt({ [HEAD]: setupCommit }, { [HEAD]: { [COMMONS]: PIN } });
        const b = base();
        const none = { get: jest.fn(async () => null as never) };
        await expect(new SubmoduleAwareRepoTokenIssuer(b, g, none).issue({ ...REPO, checkout: { commits: [HEAD], environmentId: 'env-1', submodules: [COMMONS] } })).rejects.toThrow(/no setup on the default branch/);
        await expect(new SubmoduleAwareRepoTokenIssuer(b, g).issue({ ...REPO, checkout: { commits: [HEAD], setup: { recipe: { state: 'found', content: RECIPE } } } })).rejects.toThrow(/setup/);
        expect(b.issueForSubmodule).not.toHaveBeenCalled();
    });

    it('without a setup commit the recipe a checkout commit carries is not read', async () => {
        const g = gitAt({ [HEAD]: setupCommit }, { [HEAD]: { [COMMONS]: PIN } });
        const b = base();
        const none = { get: jest.fn(async () => null as never) };
        await expect(new SubmoduleAwareRepoTokenIssuer(b, g, none).issue(runSide(HEAD))).resolves.toBe('ghs_repo');
        await expect(new SubmoduleAwareRepoTokenIssuer(b, g).issue({ ...REPO, checkout: { commits: [HEAD] } })).resolves.toBe('ghs_repo');
        expect(g.readFileAtCommit).not.toHaveBeenCalled();
        expect(b.issueForSubmodule).not.toHaveBeenCalled();
    });

    it('a first setup that is not active yet names no setup commit for a Run', async () => {
        const g = gitAt({ [SETUP_SHA]: setupCommit, [HEAD]: setupCommit }, { [SETUP_SHA]: { [COMMONS]: PIN }, [HEAD]: { [COMMONS]: PIN } });
        const b = base();
        const pending = { get: jest.fn(async () => ({ state: 'blocked', sha: SETUP_SHA, recipe: { state: 'found', content: RECIPE } }) as never) };
        await expect(new SubmoduleAwareRepoTokenIssuer(b, g, pending).issue(runSide(HEAD))).resolves.toBe('ghs_repo');
        expect(b.issueForSubmodule).not.toHaveBeenCalled();
    });

    it('a setup record passed by a suite caller names a setup commit only once it is active', async () => {
        const g = gitAt({ [SETUP_SHA]: setupCommit, [HEAD]: setupCommit }, { [SETUP_SHA]: { [COMMONS]: PIN }, [HEAD]: { [COMMONS]: PIN } });
        const b = base();
        const blocked = { state: 'blocked', sha: SETUP_SHA, recipe: { state: 'found', content: RECIPE } };
        await expect(new SubmoduleAwareRepoTokenIssuer(b, g).issue({ ...REPO, checkout: { commits: [SETUP_SHA, HEAD], setup: blocked } })).resolves.toBe('ghs_repo');
        expect(b.issueForSubmodule).not.toHaveBeenCalled();
        const active = await new SubmoduleAwareRepoTokenIssuer(b, g).issue({ ...REPO, checkout: { commits: [SETUP_SHA, HEAD], setup: { ...blocked, state: 'active' } } });
        expect(openRepoToken(active).submodules).toHaveLength(1);
    });
});
