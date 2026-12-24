import { isCommitId, isFetchableRemote } from './git-fetch-target';

describe('isFetchableRemote', () => {
    it.each([
        'https://github.com/acme/app.git',
        'https://git.acme.dev/group/sub/repo',
        'http://git.internal:8080/team/repo.git',
        'HTTPS://github.com/acme/app',
    ])('takes %s', (remote) => {
        expect(isFetchableRemote(remote)).toBe(true);
    });

    it.each([
        ['an option-shaped value', '--depth@host:a/b'],
        ['a short option', '-x'],
        ['an scp-like remote', 'git@github.com:acme/app.git'],
        ['ssh', 'ssh://git@github.com/acme/app.git'],
        ['the git protocol', 'git://github.com/acme/app.git'],
        ['a local file address', 'file:///srv/repos/app'],
        ['a local path', '/srv/repos/app'],
        ['a relative path', '../app'],
        ['a helper transport', 'ext::anything'],
        ['a helper prefix on http', 'foo::https://github.com/acme/app'],
        ['an address with a blank', 'https://github.com/acme/app --flag'],
        ['an address with a line break', 'https://github.com/acme/app\n-x'],
        ['a host that begins with a dash', 'https://-x.example/a/b'],
        ['no host', 'https://'],
        ['nothing', ''],
        ['not text', 42],
        ['undefined', undefined],
    ])('refuses %s', (_label, remote) => {
        expect(isFetchableRemote(remote)).toBe(false);
    });
});

describe('isCommitId', () => {
    it('takes a SHA-1 and a SHA-256 id', () => {
        expect(isCommitId('a'.repeat(40))).toBe(true);
        expect(isCommitId('0123456789abcdefABCDEF0123456789abcdef01')).toBe(
            true,
        );
        expect(isCommitId('b'.repeat(64))).toBe(true);
    });

    it.each([
        ['an option-shaped value', '--upload-pack=x'],
        ['a ref name', 'refs/heads/main'],
        ['a short id', 'a1b2c3d'],
        ['an id with a refspec tail', `${'a'.repeat(40)}:refs/heads/x`],
        ['41 digits', 'a'.repeat(41)],
        ['not hex', 'g'.repeat(40)],
        ['nothing', ''],
        ['undefined', undefined],
    ])('refuses %s', (_label, id) => {
        expect(isCommitId(id)).toBe(false);
    });
});
