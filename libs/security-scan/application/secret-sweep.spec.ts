import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { sweepSecrets, SWEEP_PLACES, withSecrets } from './secret-sweep';
import { readGaps } from '../domain/read-gaps';
import { repositoryChecks } from '../domain/repository-checks';
import type { KeyCheck } from '../domain/application-report';

// Built at run time so no scanner reads a key in this file.
const AWS = 'AKIA' + 'Z3K9QW7XTRB2M4PL';
const GH = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
const DB = 'postgres://app:' + 'Tr0ub4dor-9x' + '@db.internal:5432/app';

const sandboxWith = (stdout: string) => ({
    repoDir: '/repo',
    run: jest.fn(async () => ({
        exitCode: 0,
        stdout: stdout + (stdout ? '\n' : '') + 'kodus-rg-exit:0',
        stderr: '',
    })),
});
const raw = (stdout: string) => ({
    repoDir: '/repo',
    run: jest.fn(async () => ({ exitCode: 0, stdout, stderr: '' })),
});

it('keeps the kind and the line of each credential, never its value', async () => {
    const sandbox = sandboxWith(
        [
            `/repo/src/config.ts:12:${AWS}`,
            `/repo/.env:3:${DB}`,
            `/repo/test/fixtures/keys.json:1:${GH}`,
            `/repo/docs/setup.md:9:AKIAIOSFODNN7EXAMPLE`,
        ].join('\n'),
    );
    const risks = await sweepSecrets(sandbox as any);
    expect(risks).toEqual([
        {
            rule: 'repository-secret',
            severity: 'high',
            path: 'src/config.ts',
            line: 12,
            facts: ['AWS access key'],
            // The public half only, for the account's Keys check.
            keyId: AWS,
            hint: 'AKIA…M4PL',
        },
        {
            rule: 'repository-secret',
            severity: 'high',
            path: '.env',
            line: 3,
            facts: ['database URL with a password'],
        },
        {
            // One value, once, in a test file: it still looks real.
            rule: 'repository-secret',
            severity: 'medium',
            path: 'test/fixtures/keys.json',
            line: 1,
            facts: ['GitHub token', 'in a test file, looks real'],
        },
    ]);
    const checks = JSON.stringify(
        repositoryChecks([
            {
                repository: { fullName: 'o/r' },
                resources: [],
                secretRisks: risks,
            },
        ]),
    );
    // The AWS key ID is held for the account check only (dropped before the
    // report is stored); nothing shown carries a value.
    const held = risks.map(({ keyId: _id, ...kept }) => kept);
    for (const value of [AWS, GH, 'Tr0ub4dor'])
        expect(JSON.stringify(held) + checks).not.toContain(value);
    expect(checks).toContain('Credential written in the repository');
});

it('reports a place once per kind, capped, and nothing when the search fails', async () => {
    const rows = Array.from(
        { length: 50 },
        (_, i) => `/repo/f${i}.ts:1:${AWS}\n/repo/f${i}.ts:2:${AWS}`,
    ).join('\n');
    expect(await sweepSecrets(sandboxWith(rows) as any)).toHaveLength(
        SWEEP_PLACES,
    );
    const failing = {
        repoDir: '/repo',
        run: jest.fn(async () => {
            throw new Error('down');
        }),
    };
    expect(await sweepSecrets(failing as any)).toHaveLength(0);
});

it('marks a timeout as an unfinished search and raises the secrets gap, even with no rows', async () => {
    const failing = {
        repoDir: '/repo',
        run: jest.fn(async () => {
            throw new Error('timeout');
        }),
    };
    const sweep = await sweepSecrets(failing as any);
    expect(sweep).toHaveLength(0);
    expect(sweep.incomplete).toBe('timeout');
    const source = withSecrets({ id: 's' }, sweep);
    expect((source as any).secretsUnread).toBe(true);
    expect(
        readGaps({ partial: false, catalog: true, sources: [source as any] }),
    ).toContain('secrets');
});

it('keeps matches when ripgrep exits 2, and reads exit 1 as a complete empty search', async () => {
    const rows = [1, 2, 3].map((i) => `/repo/f${i}.ts:1:${AWS}`).join('\n');
    const err = await sweepSecrets(raw(rows + '\nkodus-rg-exit:2') as any);
    expect(err).toHaveLength(3);
    expect(err.incomplete).toBe('error');
    const none = await sweepSecrets(raw('kodus-rg-exit:1') as any);
    expect(none).toHaveLength(0);
    expect(none.incomplete).toBeUndefined();
    // Output with no marker and fewer rows than the cap was cut short.
    expect((await sweepSecrets(raw(rows) as any)).incomplete).toBe('timeout');
    // File text that says the marker is a row with a path, never the marker.
    const forged = await sweepSecrets(
        raw(`/repo/a.txt:1:kodus-rg-exit:2\nkodus-rg-exit:0`) as any,
    );
    expect(forged.incomplete).toBeUndefined();
});

let rg = true;
try {
    execFileSync('rg', ['--version']);
} catch {
    rg = false;
}
(rg ? it : it.skip)(
    'finds them with ripgrep in every file, hidden ones included',
    async () => {
        const dir = mkdtempSync(join(tmpdir(), 'sweep-'));
        try {
            const files: Record<string, string> = {
                '.env': `DATABASE_URL=${DB}\n`,
                'deploy/values.yaml': `token: ${GH}\n`,
                'src/a.ts': `const k = "${AWS}";\n`,
                'node_modules/x/index.js': `"${AWS}"`,
            };
            for (const [path, body] of Object.entries(files)) {
                mkdirSync(dirname(join(dir, path)), { recursive: true });
                writeFileSync(join(dir, path), body);
            }
            const sandbox = {
                repoDir: dir,
                run: async (command: string) => ({
                    exitCode: 0,
                    stdout: execFileSync('sh', ['-c', command], {
                        encoding: 'utf8',
                    }),
                    stderr: '',
                }),
            };
            const risks = await sweepSecrets(sandbox as any);
            expect(risks.map((r) => r.path + ' ' + r.facts[0]).sort()).toEqual([
                '.env database URL with a password',
                'deploy/values.yaml GitHub token',
                'src/a.ts AWS access key',
            ]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    },
);

it('passes out an AWS key ID only: never a temporary key, a secret or any other kind', async () => {
    const sandbox = sandboxWith(
        [
            `/repo/a.ts:1:${'ASIA' + 'Z3K9QW7XTRB2M4PL'}`,
            `/repo/b.ts:2:${GH}`,
            `/repo/c.ts:3:${DB}`,
            `/repo/d.ts:4:${AWS}`,
        ].join('\n'),
    );
    const risks = await sweepSecrets(sandbox as any);
    expect(risks.flatMap((r) => (r.keyId ? [r.keyId] : []))).toEqual([AWS]);
    expect(JSON.stringify(risks)).not.toContain(GH);
    expect(JSON.stringify(risks)).not.toContain('Tr0ub4dor');
});

it('says what the connected account said about each key, an active one first and critical', () => {
    const risk = (path: string, key?: KeyCheck) => ({
        rule: 'repository-secret',
        severity: 'high' as const,
        path,
        line: 1,
        facts: ['AWS access key'],
        hint: 'AKIA…M4PL',
        ...(key ? { key } : {}),
    });
    const base = { connectionId: 'c_x', environment: 'Prod' };
    const issues = repositoryChecks([
        {
            repository: { fullName: 'o/r' },
            resources: [],
            secretRisks: [
                risk('old.ts', {
                    ...base,
                    state: 'inactive',
                    owner: 'old-bot',
                }),
                risk('live.ts', {
                    ...base,
                    state: 'active',
                    owner: 'deploy-bot',
                    lastUsed: '2026-12-16',
                    service: 's3',
                }),
                risk('other.ts', { ...base, state: 'elsewhere' }),
                risk('plain.ts'),
            ],
        },
    ]).filter((i) => i.key.startsWith('secret:'));
    expect(issues.map((i) => [i.title, i.severity])).toEqual([
        ['Active AWS key written in the repository', 'critical'],
        ['Credential written in the repository', 'high'],
    ]);
    expect(issues[0].resources[0].note).toBe(
        'AWS access key · AKIA…M4PL · active in Prod · user deploy-bot · last used 2026-12-16 on s3',
    );
    const notes = issues[1].resources.map((r) => r.note);
    expect(notes).toEqual([
        'AWS access key · AKIA…M4PL · inactive in Prod · user old-bot · never used',
        'AWS access key · AKIA…M4PL · not from Prod',
        'AWS access key · AKIA…M4PL',
    ]);
});

it('lists a credential in a test or example file apart and low, unless the account says it works', () => {
    const risk = (path: string, key?: KeyCheck) => ({
        rule: 'repository-secret',
        severity: 'medium' as const,
        path,
        line: 1,
        facts: ['GitHub token'],
        ...(key ? { key } : {}),
    });
    const issues = repositoryChecks([
        {
            repository: { fullName: 'o/r' },
            resources: [],
            secretRisks: [
                risk('internal/build/progress_test.go'),
                risk('apps/runtime/src/e2e/trigger.ts'),
                risk('pkg/testdata/token.txt'),
                risk('tests/test_client.py'),
                {
                    ...risk('internal/live_test.go', {
                        connectionId: 'c_x',
                        environment: 'Prod',
                        state: 'active',
                    }),
                    facts: ['AWS access key'],
                },
                { ...risk('src/config.ts'), severity: 'high' as const },
            ],
        },
    ]).filter((i) => i.key.startsWith('secret:'));
    expect(
        issues.map((i) => [i.title, i.severity, i.resources.length]),
    ).toEqual([
        ['Active AWS key written in the repository', 'critical', 1],
        ['Credential written in the repository', 'high', 1],
        ['Possible credential, likely a sample value', 'low', 4],
    ]);
});

it('keeps real places before test files, and says more only when a real place was cut', async () => {
    const samples = Array.from(
        { length: SWEEP_PLACES },
        (_, i) => `/repo/internal/p${i}_test.go:1:${GH}`,
    );
    // One real place and 30 samples: the sample cut was only a sample.
    const risks = await sweepSecrets(
        sandboxWith(
            [...samples, `/repo/src/config.ts:4:${GH}`].join('\n'),
        ) as any,
    );
    expect(risks).toHaveLength(SWEEP_PLACES);
    expect(risks[0]).toMatchObject({ path: 'src/config.ts', severity: 'high' });
    expect(risks.more).toBeUndefined();
    // More real places than it lists: one of them was cut.
    const real = Array.from(
        { length: SWEEP_PLACES + 1 },
        (_, i) => `/repo/src/r${String(i).padStart(2, '0')}.ts:1:${GH}`,
    );
    const cut = await sweepSecrets(sandboxWith(real.join('\n')) as any);
    expect(cut).toHaveLength(SWEEP_PLACES);
    expect(cut.more).toBe(true);
    expect(withSecrets({}, cut)).toMatchObject({ secretsMore: true });
    const few = await sweepSecrets(sandboxWith(`/repo/a.ts:1:${GH}`) as any);
    expect(few.more).toBeUndefined();
    expect(withSecrets({}, few)).not.toHaveProperty('secretsMore');
});

it('does not raise the secrets gap for 40 sample places and no real one', async () => {
    const rows = Array.from(
        { length: 40 },
        (_, i) => `/repo/test/fixtures/f${i}.json:1:${GH}`,
    );
    const risks = await sweepSecrets(sandboxWith(rows.join('\n')) as any);
    expect(risks).toHaveLength(SWEEP_PLACES);
    expect(risks.every((r) => r.severity === 'low')).toBe(true);
    expect(risks.more).toBeUndefined();
});

it('keeps a strong password behind a host that says example, and the process.env fallback high', async () => {
    const strong =
        'postgres://app:' + 'Qw8ZkL3mN7xV' + '@db.prod.example.net/x';
    const risks = await sweepSecrets(
        sandboxWith(
            [
                `/repo/src/db.ts:3:const url = process.env.DATABASE_URL || "${strong}";`,
                `/repo/src/db.ts:3:${strong}`,
            ].join('\n'),
        ) as any,
    );
    expect(risks).toHaveLength(1);
    expect(risks[0]).toMatchObject({
        severity: 'high',
        facts: ['database URL with a password'],
    });
});

it('ranks a key in a benchmark or a samples file below one in real code', async () => {
    const risks = await sweepSecrets(
        sandboxWith(
            [
                `/repo/scripts/security-benchmark/secret-samples.mjs:46:${AWS}`,
                `/repo/benchmarks/run.ts:3:${GH}`,
                `/repo/src/deploy.ts:7:${GH}`,
            ].join('\n'),
        ) as any,
    );
    expect(risks.map((r) => [r.path, r.severity])).toEqual([
        ['src/deploy.ts', 'high'],
        // Looks real, once, in a samples file: above the repeated fixture.
        ['scripts/security-benchmark/secret-samples.mjs', 'medium'],
        // The same token as in src/deploy.ts: it repeats, so it is a fixture.
        ['benchmarks/run.ts', 'low'],
    ]);
});

describe('development or sample tier', () => {
    const PW = 'Tr0ub4dor-9x';
    const url = (host: string) => `postgres://app:${PW}@${host}:5432/app`;
    const sweep = (rows: string[]) =>
        sweepSecrets(sandboxWith(rows.join('\n')) as any);

    it('puts a database URL in an env template at low, the same value on a dotted host in code at high', async () => {
        const risks = await sweep([
            `/repo/.env.template:1:DATABASE_URL=${url('postgres')}`,
            `/repo/src/config.ts:4:DATABASE_URL=${url('db.acme-corp.io')}`,
        ]);
        expect(risks.map((r) => [r.path, r.severity])).toEqual([
            ['src/config.ts', 'high'],
            ['.env.template', 'low'],
        ]);
    });

    it('reads a bare service host with a common password as a sample even in code, a dotted host, an IP or a generated password as real', async () => {
        const weak = (host: string) =>
            `postgres://app:postgres@${host}:5432/app`;
        const risks = await sweep([
            `/repo/src/a.ts:1:${weak('postgres')}`,
            `/repo/src/b.ts:1:${url('10.0.0.5')}`,
            `/repo/src/c.ts:1:${url('db.internal')}`,
            `/repo/deploy/d.yaml:1:${url('prod-db')}`,
            `/repo/deploy/e.yaml:1:postgres://app:${'Xk9mQ2vL7pR4tYw8Zn3B'}@prod-db:5432/app`,
        ]);
        expect(risks.map((r) => [r.path, r.severity])).toEqual([
            ['deploy/d.yaml', 'high'],
            ['deploy/e.yaml', 'high'],
            ['src/b.ts', 'high'],
            ['src/c.ts', 'high'],
            ['src/a.ts', 'low'],
        ]);
    });

    it('reads a commented database URL with a common password as an example, but a real password or a provider key in a comment stays high', async () => {
        const risks = await sweep([
            `/repo/libs/core/log/logger.ts:640: * postgres://u:123456@db.acme-corp.io/x`,
            `/repo/libs/core/log/real.ts:2:# ${url('prod.x.rds.amazonaws.com')}`,
            `/repo/libs/core/log/other.ts:9:// ${GH}`,
        ]);
        expect(risks.map((r) => [r.path, r.facts[0], r.severity])).toEqual([
            ['libs/core/log/other.ts', 'GitHub token', 'high'],
            ['libs/core/log/real.ts', 'database URL with a password', 'high'],
            ['libs/core/log/logger.ts', 'database URL with a password', 'low'],
        ]);
    });

    it('keeps a provider key high in a README, a docs page and a Compose file: only tests, examples and env templates demote it', async () => {
        const risks = await sweep([
            `/repo/src/x.ts:1:${GH}`,
            `/repo/README.md:2:${GH}`,
            `/repo/docs/setup.md:2:${GH}`,
            `/repo/docker-compose.yml:2:${GH}`,
            `/repo/.env.example:1:${GH}`,
        ]);
        expect(risks.map((r) => [r.path, r.severity])).toEqual([
            ['README.md', 'high'],
            ['docker-compose.yml', 'high'],
            ['docs/setup.md', 'high'],
            ['src/x.ts', 'high'],
            ['.env.example', 'low'],
        ]);
    });

    it('gives the same places in the same order whatever order ripgrep printed them', async () => {
        const rows = [
            `/repo/src/b.ts:2:${GH}`,
            `/repo/src/a.ts:9:${GH}`,
            `/repo/src/a.ts:3:${AWS}`,
            `/repo/README.md:1:${GH}`,
            `/repo/src/c.ts:1:${url('postgres')}`,
            `/repo/src/d.ts:1:${DB}`,
        ];
        const one = await sweep(rows);
        const two = await sweep([...rows].reverse());
        const three = await sweep([
            rows[3],
            rows[0],
            rows[5],
            rows[1],
            rows[4],
            rows[2],
        ]);
        expect(two).toEqual(one);
        expect(three).toEqual(one);
    });

    it('keeps the same 30 places of 40 whatever the order', async () => {
        const rows = Array.from(
            { length: 40 },
            (_, i) => `/repo/src/f${String(i).padStart(2, '0')}.ts:1:${GH}`,
        );
        const one = await sweep(rows);
        const two = await sweep([...rows].reverse());
        expect(one).toHaveLength(SWEEP_PLACES);
        expect(two).toEqual(one);
        expect(one[0].path).toBe('src/f00.ts');
    });
});

describe('secret precision', () => {
    const HEADER = '-----BEGIN RSA PRIVATE KEY-----';
    const BODY = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7';
    const LOCALES = ['en', 'es', 'ja', 'pt-BR', 'zh'];
    const docRows = (tail: string) =>
        LOCALES.map(
            (l) =>
                `/repo/docs/${l}/how_to_use/github_app.mdx:131:API_GITHUB_PRIVATE_KEY="${HEADER} ${tail}"`,
        );
    const sweep = (rows: string[], run?: jest.Mock) =>
        sweepSecrets(
            run
                ? ({ repoDir: '/repo', run } as any)
                : (sandboxWith(rows.join('\n')) as any),
        );

    it('drops a private key header followed by "..." in every language copy', async () => {
        expect(await sweep(docRows('...'))).toEqual([]);
    });

    it('folds the same real-shaped row of the language copies into one place', async () => {
        const risks = await sweep(docRows(BODY));
        expect(risks).toHaveLength(1);
        expect(risks[0]).toMatchObject({
            rule: 'repository-secret',
            severity: 'high',
            path: 'docs/en/how_to_use/github_app.mdx',
            line: 131,
            alsoIn: [
                'docs/es/how_to_use/github_app.mdx',
                'docs/ja/how_to_use/github_app.mdx',
                'docs/pt-BR/how_to_use/github_app.mdx',
                'docs/zh/how_to_use/github_app.mdx',
            ],
        });
        expect(JSON.stringify(risks)).not.toContain(BODY);
    });

    describe('a header alone on its line', () => {
        const rows = `/repo/keys/id.pem:1:${HEADER}`;
        const withFollowUp = (out: string | Error) =>
            jest.fn(async (command: string) => {
                if (command.startsWith('awk')) {
                    if (out instanceof Error) throw out;
                    return { exitCode: 0, stdout: out, stderr: '' };
                }
                return {
                    exitCode: 0,
                    stdout: rows + '\nkodus-rg-exit:0',
                    stderr: '',
                };
            });

        it('drops it when the next line is not a key body', async () => {
            expect(await sweep([], withFollowUp('0\t...'))).toEqual([]);
        });

        it('keeps it when the next line is a key body', async () => {
            const risks = await sweep([], withFollowUp('0\t' + 'A'.repeat(64)));
            expect(risks.map((r) => r.path)).toEqual(['keys/id.pem']);
        });

        it('keeps it when the follow-up fails, without marking the sweep incomplete', async () => {
            const risks = await sweep([], withFollowUp(new Error('boom')));
            expect(risks.map((r) => r.path)).toEqual(['keys/id.pem']);
            expect(risks.incomplete).toBeUndefined();
        });
    });

    it('stores a Compose service-host URL at low as a sample, and a generated password at high', async () => {
        const risks = await sweep([
            '/repo/docker-compose.runtime.yml:24:postgres://runtime:runtime@runtime-postgres',
            `/repo/deploy/k8s.yml:3:postgres://app:${'Xk9mQ2vL7pR4tYw8Zn3B'}@runtime-postgres`,
        ]);
        expect(risks).toMatchObject([
            {
                path: 'deploy/k8s.yml',
                severity: 'high',
                rule: 'repository-secret',
            },
            {
                path: 'docker-compose.runtime.yml',
                severity: 'low',
                rule: 'repository-secret-sample',
                facts: [
                    'database URL with a password',
                    'development or sample',
                ],
            },
        ]);
    });

    it('keeps a 12-character non-guessable password on a bare service host at high', async () => {
        const risks = await sweep([
            `/repo/deploy/k8s.yml:3:postgres://app:${'Xk9mQ2vL7pRt'}@db:5432/app`,
        ]);
        expect(risks).toMatchObject([
            { severity: 'high', rule: 'repository-secret' },
        ]);
    });

    it('drops the masked example in a comment', async () => {
        expect(
            await sweep([
                '/repo/libs/core/log/logger.ts:644:mongodb://user:[REDACTED]@host',
            ]),
        ).toEqual([]);
    });

    it('lists a real provider key in config high, and a placeholder, a masked value, a test key and an env template low or not at all', async () => {
        const risks = await sweepSecrets(
            sandboxWith(
                [
                    `/repo/src/config.ts:2:const token = '${GH}';`,
                    '/repo/.env.example:2:GITHUB_TOKEN=ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
                    '/repo/src/log.ts:5:// token ghp_****************************** was rejected',
                    `/repo/test/github.test.ts:3:const FAKE = '${GH.replace('a1B2', 'z9Y8')}';`,
                    `/repo/.env.example:3:GITHUB_TOKEN=${GH.replace('a1B2', 'k4M5')}`,
                ].join('\n'),
            ) as any,
        );
        const high = risks.filter((r) => r.severity === 'high');
        expect(high.map((r) => [r.path, r.line])).toEqual([
            ['src/config.ts', 2],
        ]);
        // The placeholder is dropped; two distinct real-looking values in a
        // test file and an env template stay medium; nothing else rises.
        const rest = risks.filter((x) => x.path !== 'src/config.ts');
        expect(rest.map((r) => [r.path, r.rule, r.severity]).sort()).toEqual(
            [
                ['.env.example', 'repository-secret', 'medium'],
                ['test/github.test.ts', 'repository-secret', 'medium'],
            ].sort(),
        );
        expect(risks.map((r) => r.path)).not.toContain('src/log.ts');
        expect(JSON.stringify(risks)).not.toContain('xxxxxxxx');
    });

    it('still emits an AWS key in a sample path with its key ID', async () => {
        const risks = await sweep([`/repo/test/fixtures/a.json:1:${AWS}`]);
        expect(risks[0]).toMatchObject({ severity: 'medium', keyId: AWS });
    });

    describe('a provider key in a test file', () => {
        const T = 'ghp_' + 'Qw3Rt5Yu7Io9Pa1Sd2Fg4Hj6Kl8Zx0Cv3Bn5';
        const one = async (rows: string[]) =>
            sweepSecrets(sandboxWith(rows.join('\n')) as any);

        it('stays above a sample when it looks real, once', async () => {
            const [r] = await one([`/repo/src/__tests__/a.spec.ts:3:${T}`]);
            expect(r).toMatchObject({
                rule: 'repository-secret',
                severity: 'medium',
                facts: ['GitHub token', 'in a test file, looks real'],
            });
        });

        it('is a sample when the same value repeats across test files', async () => {
            const risks = await one(
                ['a', 'b', 'c'].map(
                    (n) => `/repo/src/__tests__/${n}.spec.ts:3:${T}`,
                ),
            );
            expect(risks.length).toBeGreaterThan(0);
            for (const r of risks)
                expect(r).toMatchObject({
                    rule: 'repository-secret-sample',
                    severity: 'low',
                });
        });

        it('is a sample when its shape is made up', async () => {
            const [r] = await one([
                `/repo/src/__tests__/a.spec.ts:3:ghp_${'a1'.repeat(18)}`,
            ]);
            expect(r).toMatchObject({
                rule: 'repository-secret-sample',
                severity: 'low',
            });
        });

        it('leaves a database URL to its own rules', async () => {
            const [r] = await one([
                `/repo/test/a.spec.ts:3:${DB.replace('db.internal', 'db.example.net')}`,
            ]);
            expect(r).toMatchObject({
                rule: 'repository-secret-sample',
                severity: 'low',
            });
        });
    });
});

const COMMIT = 'e980fa5d7564197f4b7519dac314f36b5078d01f';
let haveCommit = rg;
try {
    execFileSync('git', ['cat-file', '-e', `${COMMIT}^{commit}`], {
        stdio: 'ignore',
    });
} catch {
    haveCommit = false;
}
// This repository at the commit the round-2 scan read: no high place is a
// real secret, and the 30 rows are all samples.
(haveCommit ? it : it.skip)(
    'finds no high secret in this repository at the round-2 commit',
    async () => {
        const dir = mkdtempSync(join(tmpdir(), 'sweep-e980-'));
        try {
            const archive = execFileSync('git', ['archive', COMMIT], {
                maxBuffer: 1024 * 1024 * 1024,
            });
            execFileSync('tar', ['-x', '-C', dir], { input: archive });
            const sandbox = {
                repoDir: dir,
                run: async (command: string) => ({
                    exitCode: 0,
                    stdout: execFileSync('sh', ['-c', command], {
                        encoding: 'utf8',
                        maxBuffer: 64 * 1024 * 1024,
                    }),
                    stderr: '',
                }),
            };
            const risks = await sweepSecrets(sandbox as any);
            expect(risks.filter((r) => r.severity === 'high')).toEqual([]);
            expect(risks).toHaveLength(SWEEP_PLACES);
            expect(risks.more).toBeUndefined();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    },
    180_000,
);
