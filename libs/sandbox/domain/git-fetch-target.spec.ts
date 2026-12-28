import { isFetchableRemote } from './git-fetch-target';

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
