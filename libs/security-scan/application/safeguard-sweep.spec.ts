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

    it('reads no grant from a comment, and keeps the writes a partial revoke leaves', async () => {
        const found = await sweepSafeguards(
            sandboxOf({
                'db/roles.sql': [
                    '-- GRANT INSERT ON ALL TABLES IN SCHEMA public TO a_reader;',
                    '--GRANT INSERT ON ALL TABLES IN SCHEMA public TO b_reader;',
                    'SELECT 1; -- GRANT INSERT ON orders TO c_reader;',
                    '/* before:',
                    'GRANT INSERT ON orders TO d_reader;',
                    '*/',
                    'GRANT INSERT, UPDATE ON orders TO e_reader;',
                    'REVOKE INSERT ON orders FROM e_reader;',
                    'GRANT INSERT ON orders TO f_reader;',
                    'REVOKE ALL ON orders FROM f_reader;',
                    'GRANT INSERT ON orders TO g_reader;',
                    'REVOKE GRANT OPTION FOR INSERT ON orders FROM g_reader;',
                ].join('\n'),
                'db/setup.sh':
                    'psql \\\n  --command "GRANT INSERT ON orders TO h_reader"\n',
            }),
        );
        expect(rules(found)).toEqual([
            'db-reader-can-write:e_reader',
            'db-reader-can-write:g_reader',
            'db-reader-can-write:h_reader',
        ]);
    });

    it('takes no prose about a grant for one', async () => {
        const found = await sweepSafeguards(
            sandboxOf({
                'src/a.ts':
                    '// grant access on behalf of the user to update_reader\nconst t = "revoke update on file to reader";',
            }),
        );
        expect(found).toEqual({ risks: [] });
    });

    it('takes no grant of a test for one of the application', async () => {
        const found = await sweepSafeguards(
            sandboxOf({
                'src/__tests__/db.spec.ts':
                    "await db.query('GRANT UPDATE ON runs TO reader');",
            }),
        );
        expect(rules(found)).toEqual([]);
    });

    it('reads tracked files an ignore rule or a dot would hide', async () => {
        const found = await sweepSafeguards(
            sandboxOf({
                '.ignore': 'infra/\n',
                'src/auth.ts': LOGIN,
                '.platform/nginx.conf': 'limit_req zone=login burst=5;',
                'infra/roles.sql': 'GRANT INSERT ON orders TO a_reader;',
            }),
        );
        expect(rules(found)).toEqual(['db-reader-can-write:a_reader']);
    });

    it('does not let the limit of a test speak for a repository read with it', async () => {
        const found = await sweepSafeguards(
            sandboxOf({ 'src/__tests__/a.spec.ts': 'it("has a rate limit")' }),
        );
        expect(found.attemptLimit).toBeUndefined();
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

it('says a list cut at its maximum was not read to the end', async () => {
    const cut = (row: string, max: number) => Array(max).fill(row).join('\n');
    const found = await sweepSafeguards({
        repoDir: '/repo',
        run: async (command: string) =>
            ({
                stdout: command.includes('bcrypt')
                    ? 'src/auth.ts:2:\nkodus-search-end:password:0'
                    : command.includes('rate_based')
                      ? cut('src/__tests__/a.spec.ts:1:', 200)
                      : command.includes('REVOKE')
                        ? cut('db/a.sql:1:GRANT INSERT ON o TO reader', 2000)
                        : 'kodus-search-end:x:1',
                stderr: '',
                exitCode: 0,
            }) as any,
    });
    expect(found.incomplete).toBe(true);
    expect(rules(found)).toEqual(['db-reader-can-write:reader']);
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

it('searches without Unicode folding, which outlasts the time of a large repository', async () => {
    const commands: string[] = [];
    await sweepSafeguards({
        repoDir: '/repo',
        run: async (command: string) => {
            commands.push(command);
            return { stdout: '', stderr: '', exitCode: 0 } as any;
        },
    });
    expect(commands).toHaveLength(7);
    expect(commands.filter((c) => !c.includes(' --no-unicode '))).toEqual([]);
});
