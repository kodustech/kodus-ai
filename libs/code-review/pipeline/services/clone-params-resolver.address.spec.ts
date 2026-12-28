import {
    comparableGitAddress,
    parseGitRemoteUrl,
} from './clone-params-resolver.service';

describe('git remote addresses', () => {
    it('reads the repository from https and ssh remotes', () => {
        expect(parseGitRemoteUrl('https://github.com/owner/repo.git/')).toEqual(
            { fullName: 'owner/repo', name: 'repo' },
        );
        expect(parseGitRemoteUrl('git@gitlab.com:group/sub/repo.git')).toEqual({
            fullName: 'group/sub/repo',
            name: 'repo',
        });
        expect(parseGitRemoteUrl('https://github.com/owner/repo///')).toEqual({
            fullName: 'owner/repo',
            name: 'repo',
        });
    });

    it('compares addresses in one form', () => {
        expect(comparableGitAddress('git@GitHub.com:Owner/Repo.git')).toBe(
            'github.com/owner/repo',
        );
        expect(
            comparableGitAddress('https://user@github.com/owner/repo//'),
        ).toBe('github.com/owner/repo');
    });

    it('reads a long run of slashes inside the address quickly', () => {
        const address = `https://h/${'/'.repeat(50_000)}x`;
        const started = Date.now();
        parseGitRemoteUrl(address);
        comparableGitAddress(address);
        expect(Date.now() - started).toBeLessThan(200);
    });
});
