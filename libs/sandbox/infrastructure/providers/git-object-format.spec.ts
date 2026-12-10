import {
    commitIdObjectFormat,
    GIT_MESSAGES_ENV,
    objectFormatInitArgs,
    serverObjectFormat,
} from './git-object-format';

describe('serverObjectFormat (#2960)', () => {
    it('names the server format when git refuses a fetch across object formats', () => {
        expect(
            serverObjectFormat(
                'fatal: mismatched algorithms: client sha1; server sha256',
            ),
        ).toBe('sha256');
        expect(
            serverObjectFormat(
                'Command failed: git fetch\nfatal: mismatched algorithms: client sha256; server sha1\n',
            ),
        ).toBe('sha1');
    });

    it.each([
        'fatal: Authentication failed for https://x/y.git',
        "fatal: couldn't find remote ref refs/pull/1/head",
        'fatal: mismatched algorithms: client sha1; server sha1',
        // Text a remote relays arrives prefixed and is never git's own line.
        'remote: fatal: mismatched algorithms: client sha1; server sha256',
        'remote: mismatched algorithms: client sha1; server sha256',
        'error: fatal: mismatched algorithms: client sha1; server sha256',
        'fatal: mismatched algorithms: client sha1; server md5',
        'Algorithmen stimmen nicht überein: Client sha1; Server sha256',
        '',
        undefined,
        null,
    ])('does not retry %p', (output) => {
        expect(serverObjectFormat(output as any)).toBeUndefined();
    });

    it('only ever yields one of two constants, never text from the remote', () => {
        const hostile =
            'remote: rm -rf /; $(reboot)\nfatal: mismatched algorithms: client sha1; server sha256';
        expect(serverObjectFormat(hostile)).toBe('sha256');
        expect(objectFormatInitArgs('sha256')).toEqual([
            '--object-format=sha256',
        ]);
    });

    it('pins git to English messages', () => {
        expect(GIT_MESSAGES_ENV).toEqual({ LC_ALL: 'C' });
    });
});

describe('protocol v0 refusal (#2960)', () => {
    it("reads git's own line as a SHA-256 server", () => {
        expect(
            serverObjectFormat(
                "fatal: Server does not support this repository's object format\nfatal: the remote end hung up unexpectedly",
            ),
        ).toBe('sha256');
    });

    it('ignores the same words when a remote relays them', () => {
        expect(
            serverObjectFormat(
                "remote: fatal: Server does not support this repository's object format",
            ),
        ).toBeUndefined();
    });
});

describe('commitIdObjectFormat (#2960)', () => {
    it('reads a 64-digit id as SHA-256 and leaves everything else to the default', () => {
        expect(commitIdObjectFormat('a'.repeat(64))).toBe('sha256');
        expect(commitIdObjectFormat('A'.repeat(64))).toBe('sha256');
        expect(commitIdObjectFormat('a'.repeat(40))).toBeUndefined();
        expect(commitIdObjectFormat('refs/tags/v1')).toBeUndefined();
        expect(commitIdObjectFormat('g'.repeat(64))).toBeUndefined();
        expect(commitIdObjectFormat(undefined)).toBeUndefined();
    });
});
