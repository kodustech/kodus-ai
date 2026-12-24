import { bundleRepoToken, MAX_REPO_TOKEN_BUNDLE_CHARS, openRepoToken, REPO_TOKEN_BUNDLE_PREFIX, submodulesAtCommit } from './repo-token-bundle';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const PIN_A = '1'.repeat(40);
const PIN_B = '2'.repeat(40);

describe('repository token bundle', () => {
    it('is the plain token when the recipe lists no submodule, so nothing changes for it', () => {
        expect(bundleRepoToken('ghs_repo', [])).toBe('ghs_repo');
        expect(openRepoToken('ghs_repo')).toEqual({ token: 'ghs_repo', submodules: [] });
    });

    it('carries each submodule token and opens back to the same parts', () => {
        const subs = [{ path: 'packages/commons', fullName: 'acme/commons', token: 'ghs_sub', pins: { [A]: PIN_A } }];
        const text = bundleRepoToken('ghs_repo', subs);
        expect(text.startsWith(REPO_TOKEN_BUNDLE_PREFIX)).toBe(true);
        expect(openRepoToken(text)).toEqual({ token: 'ghs_repo', submodules: subs });
    });

    it('refuses a bundle too long to seal into a message', () => {
        const subs = Array.from({ length: 16 }, (_, i) => ({ path: `p/${'x'.repeat(200)}${i}`, fullName: `acme/${'y'.repeat(90)}`, token: 't'.repeat(200), pins: { [A]: PIN_A, [B]: PIN_B } }));
        expect(() => bundleRepoToken('ghs_repo', subs)).toThrow(new RegExp(`at most ${MAX_REPO_TOKEN_BUNDLE_CHARS}`));
    });

    it('refuses a bundle it cannot read', () => {
        expect(() => openRepoToken(`${REPO_TOKEN_BUNDLE_PREFIX}${Buffer.from('{"token":"x"}').toString('base64url')}`)).toThrow('malformed');
    });

    it('picks, for a claim, the commit each submodule pins at the claim commit, and names a path pinned only elsewhere', () => {
        const subs = [
            { path: 'packages/commons', fullName: 'acme/commons', token: 't1', pins: { [A]: PIN_A, [B]: PIN_B } },
            { path: 'vendor/only-b', fullName: 'acme/only-b', token: 't2', pins: { [B]: PIN_B } },
        ];
        expect(submodulesAtCommit(subs, B)).toEqual({
            fetch: [
                { path: 'packages/commons', fullName: 'acme/commons', sha: PIN_B, token: 't1' },
                { path: 'vendor/only-b', fullName: 'acme/only-b', sha: PIN_B, token: 't2' },
            ],
            unpinned: [],
            unused: [],
        });
        expect(submodulesAtCommit(subs, A)).toEqual({ fetch: [{ path: 'packages/commons', fullName: 'acme/commons', sha: PIN_A, token: 't1' }], unpinned: ['vendor/only-b'], unused: ['t2'] });
    });
});
