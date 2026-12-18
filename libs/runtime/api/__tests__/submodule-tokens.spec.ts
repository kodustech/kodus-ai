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
    it('reads the committed recipe, the URL .gitmodules gives the path (update = none does not stop it) and the pin at each commit', async () => {
        const g = git();
        await expect(resolveSubmodules(g, REPO, { commits: [BASE, HEAD] })).resolves.toEqual([{ path: 'legacy/app/packages/commons', fullName: 'acme/commons', pins: { [BASE]: PIN, [HEAD]: PIN } }]);
    });

    it('takes the environment recipe when it is not the repository one, and lists nothing for a recipe without submodules', async () => {
        const g = git({ '.gitmodules': GITMODULES });
        const setup = { recipe: { state: 'found', content: RECIPE, origin: 'authored' } };
        await expect(resolveSubmodules(g, REPO, { commits: [HEAD], setup })).resolves.toHaveLength(1);
        await expect(resolveSubmodules(git({ '.kodus/workspace.yaml': 'version: 1\nservices:\n  compose:\n    files: [docker-compose.yml]\n' }), REPO, { commits: [HEAD] })).resolves.toEqual([]);
    });

    it('fails naming the path when .gitmodules does not declare it, it is no github.com repository, or it is no submodule there', async () => {
        await expect(resolveSubmodules(git({ '.gitmodules': '' }), REPO, { commits: [HEAD], submodules: ['legacy/app/packages/commons'] })).rejects.toThrow(/legacy\/app\/packages\/commons, which \.gitmodules does not declare/);
        await expect(resolveSubmodules(git(), REPO, { commits: [HEAD], submodules: ['docs'] })).rejects.toThrow(/docs points to https:\/\/gitlab.com/);
        await expect(resolveSubmodules(git(undefined, {}), REPO, { commits: [HEAD], submodules: ['legacy/app/packages/commons'] })).rejects.toBeInstanceOf(SubmoduleUnavailableError);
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
        const token = await new SubmoduleAwareRepoTokenIssuer(b, git()).issue({ ...REPO, checkout: { commits: [HEAD] } });
        expect(openRepoToken(token)).toEqual({ token: 'ghs_repo', submodules: [{ path: 'legacy/app/packages/commons', fullName: 'acme/commons', token: 'ghs_commons', pins: { [HEAD]: PIN } }] });
        expect(b.issueForSubmodule).toHaveBeenCalledWith({ ...REPO, fullName: 'acme/commons', path: 'legacy/app/packages/commons' });
    });

    it('reads the serving setup of the environment the checkout names', async () => {
        const setups = { get: jest.fn(async () => ({ state: 'active', recipe: { state: 'found', content: RECIPE, origin: 'authored' } }) as never) };
        const token = await new SubmoduleAwareRepoTokenIssuer(base(), git({ '.gitmodules': GITMODULES }), setups).issue({ ...REPO, checkout: { commits: [HEAD], environmentId: 'env-1' } });
        expect(setups.get).toHaveBeenCalledWith('org-a', 'env-1');
        expect(openRepoToken(token).submodules).toHaveLength(1);
    });

    it('fails, never issuing a token without the submodule, when the App cannot reach its repository', async () => {
        const b = base();
        b.issueForSubmodule.mockRejectedValueOnce(new SubmoduleUnavailableError('Cannot fetch the submodule legacy/app/packages/commons (acme/commons): add it to the App installation'));
        await expect(new SubmoduleAwareRepoTokenIssuer(b, git()).issue({ ...REPO, checkout: { commits: [HEAD] } })).rejects.toThrow(/acme\/commons/);
    });
});
