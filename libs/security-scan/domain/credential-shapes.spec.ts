import {
    maskCredentials,
    credentialKind,
    firstCredential,
    KNOWN_KEY_FORMAT,
    looksLikeFixture,
    bareServiceHost,
    commentExample,
    credentialMatches,
    privateKeyBody,
} from './credential-shapes';

const key = (...parts: string[]) => parts.join('');

it.each([
    [key('AKIA', 'Z3K9QW7XTRB2M4PL'), 'AWS access key'],
    [key('sk-ant-', 'api03-Zx9Kq2LmN8pR4tV6wY1bC3dF5'), 'Anthropic key'],
    [key('sk-proj-', 'Zx9Kq2LmN8pR4tV6wY1bC3dF5gH7jK9mQ2s'), 'OpenAI key'],
    [key('AIza', 'SyD3k9QW7XTRB2M4PLz8Yv6Nc1Hj5Ga0Uep'), 'Google API key'],
    [key('sk_live_', '51Hk9QW7XTRB2M4PLz8Yv6Nc'), 'Stripe live key'],
    [key('npm_', 'Zx9Kq2LmN8pR4tV6wY1bC3dF5gH7jK9mQ2sT'), 'npm token'],
    [
        key('mongodb+srv://', 'svc:Gk82-pLq7z@cluster0.x.net'),
        'database URL with a password',
    ],
    [
        key(
            '"private_key_id": "',
            'a'.repeat(3),
            '1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5'.slice(0, 37),
            '"',
        ),
        'Google service account key',
    ],
])('knows %s by its shape', (value, kind) => {
    expect(credentialKind(value)).toBe(kind);
    expect(new RegExp(KNOWN_KEY_FORMAT).test(value)).toBe(true);
});

it.each([
    'AKIAIOSFODNN7EXAMPLE',
    key('ghp_', 'x'.repeat(36)),
    'postgres://user:password@localhost/db',
    'postgres://user:${DB_PASSWORD}@localhost/db',
    'mysql://root:changeme1@db/app',
])('leaves the placeholder %s alone', (value) => {
    expect(credentialKind(value)).toBeUndefined();
});

it.each([
    key('postgres://runtime:', 'Rt7kq2Lm9w', '@localhost:5442/kodus_runtime'),
    key('amqp://dev:', 'Rt7kq2Lm9w', '@127.0.0.1:5672/kodus-ai'),
    key('mongodb://kodusdev:', 'Rt7kq2Lm9w', '@host.docker.internal:27017/db'),
    key('redis://app:', 'Rt7kq2Lm9w', '@[::1]:6379'),
])('leaves %s alone: it opens a database on the same machine', (value) => {
    expect(new RegExp(KNOWN_KEY_FORMAT).test(value)).toBe(true);
    expect(credentialKind(value)).toBeUndefined();
});

it.each([
    key('postgres://runtime:', 'Rt7kq2Lm9w', '@localhost.attacker.net/db'),
    key('postgres://runtime:', 'Rt7kq2Lm9w', '@db.internal.acme.io/db'),
    key('postgres://runtime:', 'Rt7kq2Lm9w', '@127.0.0.1.nip.io/db'),
])('still reports %s: the host is another machine', (value) => {
    expect(credentialKind(value)).toBe('database URL with a password');
});

it('names the first credential of a text by kind and line only', () => {
    const body = 'a\nAKIAIOSFODNN7EXAMPLE\n' + key('AKIA', 'Z3K9QW7XTRB2M4PL');
    expect(firstCredential(body)).toEqual({ kind: 'AWS access key', line: 3 });
});

it('is a pattern every ripgrep build accepts: no escaped slash', () => {
    expect(KNOWN_KEY_FORMAT).not.toContain('\\/');
});

it('masks a quoted credential by its kind, leaving placeholders and prose alone', () => {
    const live = key('AKIA', 'Z3K9QW7XTRB2M4PL');
    expect(
        maskCredentials(`const k = "${live}"; // AKIAIOSFODNN7EXAMPLE`),
    ).toBe('const k = "[AWS access key removed]"; // AKIAIOSFODNN7EXAMPLE');
});

it('still masks a local database password wherever text is shown, though it is not reported', () => {
    const local = key(
        'postgres://runtime:',
        'Rt7kq2Lm9w',
        '@localhost:5442/db',
    );
    expect(credentialKind(local)).toBeUndefined();
    expect(maskCredentials(`url = "${local}"`)).toBe(
        'url = "[database URL with a password removed]:5442/db"',
    );
});

it('tells a bare service host from a dotted name, an IP and a placeholder', () => {
    const u = (h: string) => `postgres://app:Tr0ub4dor-9x@${h}/db`;
    expect(bareServiceHost(u('postgres:5432'))).toBe(true);
    expect(bareServiceHost(u('mongo-db'))).toBe(true);
    expect(bareServiceHost(u('db.internal:5432'))).toBe(false);
    expect(bareServiceHost(u('10.0.0.5:5432'))).toBe(false);
    expect(bareServiceHost(u('${DB_HOST}:5432'))).toBe(false);
});

it('reads a comment line by its first mark', () => {
    for (const l of [' * x', '// x', '  /* x', '# x'])
        expect(commentExample(l)).toBe(true);
    expect(commentExample('const a = 1; // x')).toBe(false);
});

describe('placeholders and key bodies', () => {
    const REAL_BODY = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC';
    it('does not read a masked URL password as a credential', () => {
        const line =
            ' * e.g. "mongodb://user:secret@host/db" → "mongodb://user:[REDACTED]@host/db"';
        expect(credentialMatches(line)).toEqual([]);
        expect(firstCredential(line)).toBeUndefined();
        for (const t of [
            'postgres://u:<password>@h/db',
            'postgres://u:*****@h/db',
            'postgres://u:${PASSWORD}@h/db',
        ])
            expect(credentialMatches(t)).toEqual([]);
    });
    it('needs a key body after a private key header', () => {
        expect(
            credentialMatches(
                'API_GITHUB_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY----- ..."',
            ),
        ).toEqual([]);
        expect(
            credentialMatches(`-----BEGIN PRIVATE KEY----- ${REAL_BODY}`).map(
                (m) => m.kind,
            ),
        ).toEqual(['private key']);
        expect(
            credentialMatches('-----BEGIN RSA PRIVATE KEY-----').map(
                (m) => m.kind,
            ),
        ).toEqual(['private key']);
    });
    it('reads a header ending a string literal split over lines, or a redirect, as a key', () => {
        for (const line of [
            'const key = "-----BEGIN RSA PRIVATE KEY-----\\n" +',
            'String k = "-----BEGIN PRIVATE KEY-----\\n"+',
            'echo "-----BEGIN RSA PRIVATE KEY-----" > k.pem',
        ])
            expect(credentialMatches(line).map((m) => m.kind)).toEqual([
                'private key',
            ]);
        expect(privateKeyBody('-----BEGIN RSA PRIVATE KEY-----\\n" +')).toBe(
            'empty',
        );
    });
    it('keeps a real password found and masked when the host carries a trailing ellipsis', () => {
        const line =
            'see postgres://admin:' + 'Xk9mQ2vL7pRt' + '@db.prod.internal...';
        expect(credentialMatches(line).map((m) => m.kind)).toEqual([
            'database URL with a password',
        ]);
        expect(maskCredentials(line)).not.toContain('Xk9mQ2vL7pRt');
        // A placeholder in the password itself is still one.
        expect(credentialMatches('postgres://u:pa...ss12@h/db')).toEqual([]);
    });
});

describe('a database URL read by its password, not its host', () => {
    it('reports a strong password behind a host that says example', () => {
        const url = key(
            'postgres://app:',
            'Qw8ZkL3mN7xV',
            '@db.prod.example.net/x',
        );
        expect(credentialKind(url)).toBe('database URL with a password');
        expect(credentialMatches(`DB = "${url}"`).map((m) => m.kind)).toEqual([
            'database URL with a password',
        ]);
    });
    it.each([
        'postgres://user:password@host/db',
        'mongodb://user:secret@host/db',
        'postgres://app:example@db.prod.internal/x',
        'postgres://app:[REDACTED]@db.prod.internal/x',
        'postgres://app:<password>@db.prod.internal/x',
    ])('still drops the placeholder %s', (url) => {
        expect(credentialKind(url)).toBeUndefined();
    });
    it('reads a private key header followed by prose as none', () => {
        expect(privateKeyBody('-----BEGIN RSA PRIVATE KEY----- ...')).toBe(
            'none',
        );
    });
    it('keeps a process.env fallback URL high', () => {
        const url = key(
            'postgres://app:',
            'Qw8ZkL3mN7xV',
            '@db.prod.example.net/x',
        );
        expect(
            credentialMatches(`const u = process.env.DB_URL || "${url}"`),
        ).toHaveLength(1);
    });
});

describe('looksLikeFixture', () => {
    const real = 'ghp_' + 'Qw3Rt5Yu7Io9Pa1Sd2Fg4Hj6Kl8Zx0Cv3Bn5';
    it('reads shape and repetition, never a database URL', () => {
        expect(looksLikeFixture('GitHub token', real)).toBe(false);
        expect(looksLikeFixture('GitHub token', 'ghp_' + 'a'.repeat(36))).toBe(
            true,
        );
        expect(
            looksLikeFixture('GitHub token', 'ghp_abcdefQw3Rt5Yu7Io9Pa1'),
        ).toBe(true);
        expect(
            looksLikeFixture('GitHub token', 'ghp_Qw3Rt5Yu7123456Pa1Sd2'),
        ).toBe(true);
        expect(
            looksLikeFixture('GitHub token', real, { places: 3, files: 1 }),
        ).toBe(true);
        expect(
            looksLikeFixture('GitHub token', real, { places: 2, files: 2 }),
        ).toBe(true);
        expect(
            looksLikeFixture('GitHub token', real, { places: 2, files: 1 }),
        ).toBe(false);
        expect(
            looksLikeFixture('database URL with a password', 'a'.repeat(40), {
                places: 9,
                files: 9,
            }),
        ).toBe(false);
    });
});

describe('maskCredentials on a private key', () => {
    const line = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7'.padEnd(
        64,
        'Q',
    );
    const last = 'aB3dE5fG7h==';
    const head = '-----BEGIN PRIVATE KEY-----';
    const tail = '-----END PRIVATE KEY-----';

    it('hides an encrypted key cut before its end', () => {
        const key = 'MIIEpAIBAAKCAQEA0Zq7'.repeat(3);
        const out = maskCredentials(
            `a\n-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-256-CBC,0A1B2C3D\n\n${key}\n${key}`,
        );
        expect(out).toBe('a\n[private key removed]');
    });

    it.each([
        ['as a file', [head, line, line, last, tail].join('\n')],
        ['escaped in a string', [head, line, line, last, tail].join('\\n')],
        [
            'joined over lines of code',
            [head, line, line, last, tail]
                .map((l) => `"${l}\\n"`)
                .join(' +\n    '),
        ],
    ])('removes every line of one written %s', (_name, key) => {
        const out = maskCredentials('before ' + key + ' after');
        expect(out).toContain('[private key removed]');
        expect(out).not.toContain(line.slice(0, 20));
        expect(out).not.toContain(last);
        expect(out).toMatch(/^before .* after$/s);
    });

    it('removes the lines of one whose end was cut off', () => {
        const out = maskCredentials(
            [head, line, line].join('\n') + '\nSee a.ts',
        );
        expect(out).toBe('[private key removed]\nSee a.ts');
    });

    it('leaves a documented header and the text after it', () => {
        const doc = head + ' ...\nPaste the key here.\n' + tail;
        expect(maskCredentials(doc)).toBe(doc);
    });

    it('reads many headers without an end in time that grows with the text', () => {
        const started = performance.now();
        maskCredentials((head + '\n').repeat(5_000));
        expect(performance.now() - started).toBeLessThan(1000);
    });
});
