import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { sweepSecrets, SWEEP_PLACES } from './secret-sweep';
import { repositoryChecks } from '../domain/repository-checks';

// Built at run time so no scanner reads a key in this file.
const AWS = 'AKIA' + 'Z3K9QW7XTRB2M4PL';
const GH = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
const DB = 'postgres://app:' + 'Tr0ub4dor-9x' + '@db.internal:5432/app';

const sandboxWith = (stdout: string) => ({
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
        },
        {
            rule: 'repository-secret',
            severity: 'high',
            path: '.env',
            line: 3,
            facts: ['database URL with a password'],
        },
        {
            rule: 'repository-secret',
            severity: 'medium',
            path: 'test/fixtures/keys.json',
            line: 1,
            facts: ['GitHub token'],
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
    for (const value of [AWS, GH, 'Tr0ub4dor'])
        expect(JSON.stringify(risks) + checks).not.toContain(value);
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
    expect(await sweepSecrets(failing as any)).toEqual([]);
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
