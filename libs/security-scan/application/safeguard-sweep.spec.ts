import { execFile } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

import { hasRipgrep } from '../domain/surface/testing/fake-grep';
import { repositoryChecks } from '../domain/repository-checks';
import { sweepSafeguards } from './safeguard-sweep';

const dirs: string[] = [];
afterAll(() =>
    dirs.forEach((d) => rmSync(d, { recursive: true, force: true })),
);
/** The sandbox's shell over a folder of our own files. */
function sandboxOf(files: Record<string, string>) {
    const repoDir = mkdtempSync(join(tmpdir(), 'safeguards-'));
    dirs.push(repoDir);
    for (const [file, body] of Object.entries(files)) {
        mkdirSync(dirname(join(repoDir, file)), { recursive: true });
        writeFileSync(join(repoDir, file), body);
    }
    const env = { ...process.env };
    delete env.RIPGREP_CONFIG_PATH;
    return {
        repoDir,
        run: (command: string) =>
            new Promise<any>((resolve) =>
                execFile('sh', ['-c', command], { env }, (_e, stdout, stderr) =>
                    resolve({ stdout, stderr, exitCode: 0 }),
                ),
            ),
    };
}
const LOGIN =
    "router.post('/login', async (req, res) => {\n  const ok = await bcrypt.compare(req.body.password, user.hash);\n});\n";
const rules = (s: Awaited<ReturnType<typeof sweepSafeguards>>) =>
    s.risks.map((r) => r.rule + (r.name ? ':' + r.name : ''));

const run = hasRipgrep() ? describe : describe.skip;
run('sweepSafeguards', () => {
    it('says a password sign-in has no attempt limit, and no second step', async () => {
        const found = await sweepSafeguards(
            sandboxOf({ 'src/auth.ts': LOGIN }),
        );
        expect(found.risks).toEqual([
            {
                rule: 'signin-no-attempt-limit',
                severity: 'medium',
                path: 'src/auth.ts',
                line: 2,
                facts: ['no second sign-in step found either'],
            },
        ]);
        expect(found.incomplete).toBeUndefined();
    });

    it.each([
        [
            'the code',
            'src/app.ts',
            "import rateLimit from 'express-rate-limit';",
        ],
        [
            'the firewall',
            'infra/waf.tf',
            'rate_based_statement {\n limit = 100\n}',
        ],
        ['the proxy', 'deploy/nginx.conf', 'limit_req zone=login burst=5;'],
    ])('is quiet when %s limits attempts', async (_n, path, body) => {
        const found = await sweepSafeguards(
            sandboxOf({ 'src/auth.ts': LOGIN, [path]: body }),
        );
        expect(rules(found)).toEqual([]);
        expect(found.attemptLimit).toBe(true);
    });

    it('does not take a test or a package list for a limit, nor a test for a sign-in', async () => {
        const quiet = await sweepSafeguards(
            sandboxOf({ 'src/__tests__/auth.spec.ts': LOGIN }),
        );
        expect(rules(quiet)).toEqual([]);
        const found = await sweepSafeguards(
            sandboxOf({
                'src/auth.ts': LOGIN,
                'README.md': 'TODO: rate limit',
                'package.json': '{"dependencies":{"express-rate-limit":"1"}}',
                'src/__tests__/a.spec.ts': 'it("has a rate limit")',
            }),
        );
        expect(rules(found)).toEqual(['signin-no-attempt-limit']);
    });

    it('reads what a grant lets a database user do, over several lines, less what is taken back', async () => {
        const found = await sweepSafeguards(
            sandboxOf({
                'db/roles.sql': [
                    'GRANT SELECT ON ALL TABLES IN SCHEMA public TO viewer;',
                    'GRANT SELECT, INSERT, UPDATE, DELETE',
                    '  ON ALL TABLES IN SCHEMA public',
                    '  TO reports_reader;',
                    'GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO app;',
                    'GRANT UPDATE ON orders TO app_two;',
                    'GRANT INSERT ON ALL TABLES IN SCHEMA public TO old_reader;',
                    'REVOKE INSERT ON ALL TABLES IN SCHEMA public FROM old_reader;',
                    "GRANT ALL ON shop.* TO 'web'@'%' IDENTIFIED BY 'not-a-real-one';",
                ].join('\n'),
            }),
        );
        expect(rules(found)).toEqual([
            'db-reader-can-write:reports_reader',
            'db-write-everything:app',
            'db-write-everything:web',
        ]);
        expect(found.risks[0].line).toBe(2);
        expect(JSON.stringify(found)).not.toContain('not-a-real-one');
    });

    it('says chats are stored unmasked only where a model is called and nothing masks', async () => {
        const chat = {
            'src/chat.ts':
                'const r = await ai.chat.completions.create({ messages });\nawait db.messages.insertOne({ text });',
        };
        expect(rules(await sweepSafeguards(sandboxOf(chat)))).toEqual([
            'chat-stored-unmasked',
        ]);
        expect(
            rules(
                await sweepSafeguards(
                    sandboxOf({
                        ...chat,
                        'src/mask.ts': 'export const redactSecrets = 1;',
                    }),
                ),
            ),
        ).toEqual([]);
    });

    it('tells the vulnerable panel of the eval from its fixed twin', async () => {
        const { cases } = jest.requireActual(
            '../../../evals/security-scan/breach-cases.json',
        );
        const [vulnerable, twin] = await Promise.all(
            cases.map((c: { files: Record<string, string> }) =>
                sweepSafeguards(sandboxOf(c.files)),
            ),
        );
        expect(rules(vulnerable)).toEqual([
            'signin-no-attempt-limit',
            'db-reader-can-write:reports_reader',
        ]);
        expect(rules(twin)).toEqual([]);
    });
});

it('never says a protection is missing when the search did not finish', async () => {
    const found = await sweepSafeguards({
        repoDir: '/repo',
        run: async (command: string) => {
            if (command.includes('rate_based')) throw new Error('timeout');
            return {
                stdout: command.includes('bcrypt')
                    ? 'src/auth.ts:2:\nkodus-search-end:password:0'
                    : 'kodus-search-end:x:1',
                stderr: '',
                exitCode: 0,
            } as any;
        },
    });
    expect(found).toEqual({ risks: [], incomplete: true });
});

it('drops the sign-in row when a repository read with it has the limit', () => {
    const app = {
        repository: { fullName: 'org/app' },
        resources: [],
        safeguardRisks: [
            {
                rule: 'signin-no-attempt-limit',
                severity: 'medium' as const,
                path: 'src/auth.ts',
                line: 2,
            },
        ],
    };
    const gateway = {
        repository: { fullName: 'org/gateway' },
        resources: [],
        attemptLimit: true as const,
    };
    expect(repositoryChecks([app]).map((i) => i.key)).toEqual([
        'safeguard:signin-no-attempt-limit',
    ]);
    expect(repositoryChecks([app, gateway])).toEqual([]);
});
