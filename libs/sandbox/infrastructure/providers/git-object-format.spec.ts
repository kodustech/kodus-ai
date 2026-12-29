import {
    commitIdObjectFormat,
    GIT_MESSAGES_ENV,
    objectFormatInitArgs,
    refusedObjectFormat,
    serverObjectFormat,
} from './git-object-format';

describe('serverObjectFormat (#2960)', () => {
    it('reads the line when the output ends its lines with CRLF', () => {
        expect(
            serverObjectFormat(
                'fatal: mismatched algorithms: client sha1; server sha256\r\nfatal: the remote end hung up unexpectedly\r\n',
            ),
        ).toBe('sha256');
    });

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
    const line =
        "fatal: Server does not support this repository's object format\nfatal: the remote end hung up unexpectedly";

    it('is the format the client does not use, in either direction', async () => {
        const read = (v: string) => async () => v;
        expect(await refusedObjectFormat(line, undefined, read('sha1\n'))).toBe(
            'sha256',
        );
        expect(
            await refusedObjectFormat(line, undefined, read('sha256\n')),
        ).toBe('sha1');
        expect(await refusedObjectFormat(line, 'sha256', read('sha1'))).toBe(
            'sha1',
        );
        expect(await refusedObjectFormat(line, 'sha1', read('sha256'))).toBe(
            'sha256',
        );
    });

    it('takes an unreadable client for SHA-1 and does not ask when it knows', async () => {
        const failing = jest.fn(async () => {
            throw new Error('no shell');
        });
        expect(await refusedObjectFormat(line, undefined, failing)).toBe(
            'sha256',
        );
        const never = jest.fn(async () => 'sha256');
        await refusedObjectFormat(line, 'sha1', never);
        expect(never).not.toHaveBeenCalled();
    });

    it('still names the format when git does, without asking the client', async () => {
        const never = jest.fn(async () => 'sha1');
        expect(
            await refusedObjectFormat(
                'fatal: mismatched algorithms: client sha1; server sha256',
                undefined,
                never,
            ),
        ).toBe('sha256');
        expect(never).not.toHaveBeenCalled();
    });

    it('ignores the same words when a remote relays them', async () => {
        expect(
            await refusedObjectFormat(
                "remote: fatal: Server does not support this repository's object format",
                undefined,
                async () => 'sha1',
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
