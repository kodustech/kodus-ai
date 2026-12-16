import { execFileSync } from 'node:child_process';
import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// The tools the script runs, without openssl: the Runtime cell's init
// container (bash on busybox) has no openssl.
const TOOLS = [
    'cat',
    'cut',
    'grep',
    'mktemp',
    'od',
    'paste',
    'rm',
    'sort',
    'tr',
];

function binWithout(dir: string): string {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    for (const tool of TOOLS) {
        const at = execFileSync('bash', ['-c', `command -v ${tool}`], {
            encoding: 'utf8',
        }).trim();
        symlinkSync(at, join(bin, tool));
    }
    return bin;
}

it('generates random 32-byte hex keys when openssl is not installed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kodus-preview-no-openssl-'));
    try {
        const env = join(dir, '.env');
        const template = join(dir, '.env.template');
        const lines = [
            'API_PG_DB_HOST=db_postgres',
            'API_CRYPTO_KEY=op://test/crypto/password',
            'API_JWT_SECRET=op://test/jwt/password',
            'API_OPEN_AI_API_KEY=op://test/openai/password',
        ];
        writeFileSync(template, lines.join('\n'));
        writeFileSync(env, lines.join('\n'));
        const bash = execFileSync('bash', ['-c', 'command -v bash'], {
            encoding: 'utf8',
        }).trim();
        const path = binWithout(dir);
        // The PATH the script gets really has no openssl.
        expect(() =>
            execFileSync(bash, ['-c', 'command -v openssl'], {
                env: { PATH: path },
            }),
        ).toThrow();
        execFileSync(
            bash,
            [
                resolve('scripts/preview/neutralize-preview-env.sh'),
                env,
                template,
            ],
            { env: { PATH: path }, stdio: 'pipe' },
        );
        const vars = Object.fromEntries(
            readFileSync(env, 'utf8')
                .split('\n')
                .filter((line) => /^[A-Z_]+=/.test(line))
                .map((line) => [
                    line.slice(0, line.indexOf('=')),
                    line.slice(line.indexOf('=') + 1),
                ]),
        );
        expect(vars.API_CRYPTO_KEY).toMatch(/^[0-9a-f]{64}$/);
        expect(vars.API_JWT_SECRET).toMatch(/^[0-9a-f]{64}$/);
        expect(vars.API_JWT_SECRET).not.toBe(vars.API_CRYPTO_KEY);
        expect(vars.API_OPEN_AI_API_KEY).toBe('preview-disabled');
        expect(vars.API_PG_DB_HOST).toBe('db_postgres');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
