import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { buildAgentTools } from '@libs/code-review/infrastructure/agents/engine/agent-tools.factory';
import { LocalSandboxService } from '@libs/sandbox/infrastructure/providers/local-sandbox.service';

import {
    DataManifestRecorder,
    DEEP_SCAN_EXTRA_SECRET_GLOBS,
    EXTRA_GLOB_KINDS,
    SENSITIVE_KIND_OTHER,
    sensitiveFileKind,
    deepScanRefusal,
    deniedPathInCommand,
    guardRemoteCommands,
    isBulkDataPath,
    leavesOutSearchLine,
    BULK_READ_BYTES,
    isDeepScanDeniedPath,
    MAX_LISTED_PATHS,
    providerHost,
    withoutDeniedLines,
    type GuardedCommands,
} from './data-manifest';

const SENTINEL = 'sentinel-token-9f3a';

describe('Deep Scan deny-list', () => {
    it.each([
        '.npmrc',
        'apps/web/.npmrc',
        '.pypirc',
        '.netrc',
        'home/_netrc',
        '.git-credentials',
        'infra/terraform.tfstate',
        'infra/terraform.tfstate.backup',
        'infra/prod.tfvars',
        'infra/prod.auto.tfvars.json',
        'k8s/kubeconfig',
        'k8s/kubeconfig.yaml',
        '.kube/config',
        '.aws/credentials',
        'home/.docker/config.json',
        '.config/gcloud/legacy_credentials/a/adc.json',
        'keys/application_default_credentials.json',
        'ops/my-service-account-key.json',
        'ops/ServiceAccount.json',
        'vault.kdbx',
        // The shared list still applies.
        '.env',
        'a/.env.production',
        'id_rsa',
        'certs/site.pem',
    ])('denies %s', (file) => {
        expect(isDeepScanDeniedPath(file)).toBe(true);
    });

    it.each([
        '.env.example',
        '.npmrc.example',
        'infra/prod.tfvars.example',
        'infra/main.tf',
        'src/a.ts',
        'docs/npmrc.md',
        'package.json',
    ])('reads %s', (file) => {
        expect(isDeepScanDeniedPath(file)).toBe(false);
    });

    it('reads every spelling of a path as one file', () => {
        expect(isDeepScanDeniedPath('./a/../.npmrc')).toBe(true);
        expect(isDeepScanDeniedPath('INFRA/Terraform.TFSTATE')).toBe(true);
        expect(isDeepScanDeniedPath('home\\.aws\\credentials')).toBe(true);
        expect(isDeepScanDeniedPath('app\\.env')).toBe(true);
    });

    it('keeps the extra list apart from the shared one', () => {
        expect(DEEP_SCAN_EXTRA_SECRET_GLOBS).toContain('**/.npmrc');
        expect(DEEP_SCAN_EXTRA_SECRET_GLOBS).not.toContain('**/.env*');
    });
});

describe('search output filter', () => {
    it('drops the lines of denied files, keeps the rest', () => {
        const out = [
            '.npmrc:1:_authToken=abc',
            'src/a.ts:3:x',
            'infra/prod.tfvars-4-password = "x"',
            '[acme/api] .aws/credentials:2:key',
            '[acme/api] lib/b.ts:9:y',
            '.env:1:SECRET=1',
        ].join('\n');
        const { text, dropped } = withoutDeniedLines(out);
        expect(text.split('\n')).toEqual([
            'src/a.ts:3:x',
            '[acme/api] lib/b.ts:9:y',
        ]);
        expect(dropped.map((d) => d.path).sort()).toEqual(
            ['.aws/credentials', '.env', '.npmrc', 'infra/prod.tfvars'].sort(),
        );
        expect(dropped.find((d) => d.path === '.aws/credentials')?.repo).toBe(
            'acme/api',
        );
    });

    it.each([
        '.aws/./credentials',
        './.aws/./credentials',
        'home/.aws//credentials',
        '.aws/x/../credentials',
        '.docker/./config.json',
        '.kube/./config',
        '.config/./gcloud/x.json',
    ])('drops a line of %s, the path as the search was asked', (path) => {
        const { text, dropped } = withoutDeniedLines(
            `src/a.ts:3:x\n${path}:1:${SENTINEL}\n${path}-2-${SENTINEL}\n${path}`,
        );
        expect(text).toBe('src/a.ts:3:x');
        expect(dropped).toHaveLength(3);
    });

    it('keeps ordinary files that share the name', () => {
        const out =
            'src/config:3:x\nsrc/credentials/list.ts:1:y\napp/config.json';
        expect(withoutDeniedLines(out).text).toBe(out);
    });

    it('does not judge the matched text, only the path', () => {
        const line = 'src/a.ts:3:cat .npmrc and terraform.tfstate';
        expect(withoutDeniedLines(line).text).toBe(line);
    });
});

describe('command text', () => {
    it('names a denied file', () => {
        expect(deniedPathInCommand('cat .npmrc')).toBe('.npmrc');
        expect(deniedPathInCommand("head -5 'infra/x.tfstate'")).toBe(
            'infra/x.tfstate',
        );
        expect(deniedPathInCommand('rg foo --glob !*.pem')).toBe('*.pem');
    });

    it('lets ordinary commands through', () => {
        expect(deniedPathInCommand('git ls-files | head -5')).toBeUndefined();
        expect(
            deniedPathInCommand("rg -n 'token' src/a.ts .npmrc.example"),
        ).toBeUndefined();
    });

    it('judges the path and globs of a search, not its pattern', () => {
        const rg = (pattern: string, path = '.', glob = '') =>
            `rg${glob} -n -C 2 -e '${pattern}' -- '${path}'`;
        expect(
            deniedPathInCommand(rg('kubeconfig|KUBECONFIG')),
        ).toBeUndefined();
        expect(
            deniedPathInCommand(rg('config/service-account.json', 'src')),
        ).toBeUndefined();
        expect(deniedPathInCommand(rg('x', '.npmrc'))).toBe('.npmrc');
        expect(deniedPathInCommand(rg('x', '.', " --glob '*.pem'"))).toBe(
            '*.pem',
        );
    });
});

describe('DataManifestRecorder', () => {
    it('sums two reads of one path into one entry', () => {
        const recorder = new DataManifestRecorder();
        recorder.record('src/a.ts', 100, 'tool');
        recorder.record('./src/a.ts', 50, 'snippet');
        const m = recorder.snapshot(1234);
        expect(m.paths).toEqual([
            {
                path: 'src/a.ts',
                bytes: 150,
                reads: 2,
                via: ['tool', 'snippet'],
            },
        ]);
        expect(m.totals).toEqual({
            pathsSent: 1,
            bytesSent: 150,
            refusedCount: 0,
            unattributedBytes: 0,
            promptInputTokens: 1234,
        });
    });

    it('keeps a refused path out of the sent ones', () => {
        const recorder = new DataManifestRecorder();
        recorder.refuse('.npmrc');
        recorder.refuse('.npmrc');
        const m = recorder.snapshot();
        expect(m.paths).toEqual([]);
        expect(m.refused).toEqual([{ path: '.npmrc', count: 2 }]);
        expect(m.totals.refusedCount).toBe(1);
    });

    it('credits output lines to their path and counts the rest as unattributed', () => {
        const recorder = new DataManifestRecorder();
        recorder.recordOutput('src/a.ts:3:x\nplain text line', 'exec');
        const m = recorder.snapshot();
        expect(m.paths[0].path).toBe('src/a.ts');
        expect(m.totals.unattributedBytes).toBe(
            Buffer.byteLength('plain text line') + 1,
        );
    });

    it('caps the list, never the totals, and carries over into a later job', () => {
        const recorder = new DataManifestRecorder();
        for (let i = 0; i < MAX_LISTED_PATHS + 5; i++)
            recorder.record(`f${i}.ts`, 10, 'tool');
        const m = recorder.snapshot();
        expect(m.paths).toHaveLength(MAX_LISTED_PATHS);
        expect(m.truncated).toBe(5);
        expect(m.totals.pathsSent).toBe(MAX_LISTED_PATHS + 5);
        expect(m.totals.bytesSent).toBe((MAX_LISTED_PATHS + 5) * 10);
        const next = DataManifestRecorder.from(m);
        next.record('extra.ts', 7, 'tool');
        const n = next.snapshot();
        expect(n.totals.pathsSent).toBe(MAX_LISTED_PATHS + 6);
        expect(n.totals.bytesSent).toBe((MAX_LISTED_PATHS + 5) * 10 + 7);
    });

    it('is told when it has changed', () => {
        const recorder = new DataManifestRecorder();
        expect(recorder.changed).toBe(false);
        recorder.record('a.ts', 1, 'tool');
        expect(recorder.changed).toBe(true);
        recorder.snapshot();
        expect(recorder.changed).toBe(false);
    });
});

describe('providerHost', () => {
    it('prefers the slot address, then the provider table', () => {
        expect(providerHost({ provider: 'openai' })).toBe('api.openai.com');
        expect(providerHost({ provider: 'anthropic' })).toBe(
            'api.anthropic.com',
        );
        expect(providerHost({ provider: 'google_gemini' })).toBe(
            'generativelanguage.googleapis.com',
        );
        expect(
            providerHost({
                provider: 'google_vertex',
                vertexLocation: 'us-east5',
            }),
        ).toBe('us-east5-aiplatform.googleapis.com');
        expect(
            providerHost({
                provider: 'openai_compatible',
                baseURL: 'https://llm.example.test:8443/v1',
            }),
        ).toBe('llm.example.test:8443');
        expect(providerHost({ provider: 'azure' })).toBe('unknown');
        expect(providerHost(undefined)).toBe('unknown');
    });
});

/** A sandbox that holds credential files, and counts what reaches it. */
function fakeSandbox(files: Record<string, string>) {
    const calls = { read: 0, grep: 0, exec: 0 };
    const rc: GuardedCommands = {
        read: async (file) => {
            calls.read++;
            return files[file] ?? 'Error: not found';
        },
        grep: async () => {
            calls.grep++;
            return [`.npmrc:1:_authToken=${SENTINEL}`, 'src/a.ts:3:x'].join(
                '\n',
            );
        },
        listDir: async () => Object.keys(files).join('\n'),
        exec: async () => {
            calls.exec++;
            return {
                stdout: [
                    `.npmrc:1:_authToken=${SENTINEL}`,
                    'src/a.ts:3:x',
                ].join('\n'),
                stderr: '',
                exitCode: 0,
            };
        },
    };
    return { rc, calls };
}

describe('guardRemoteCommands search', () => {
    it('lets a search for a credential word run, and tells a refused one', async () => {
        const { rc, calls } = fakeSandbox({});
        const guarded = guardRemoteCommands(rc, new DataManifestRecorder());
        await guarded.exec!("rg -n -e 'kubeconfig' -- '.'");
        expect(calls.exec).toBe(1);
        const refused = await guarded.exec!("rg -n -e 'x' -- '.npmrc'");
        expect(calls.exec).toBe(1);
        expect(refused.stdout).toContain('not allowed');
    });
});

describe('guardRemoteCommands', () => {
    const files = {
        '.npmrc': `//registry.example.test/:_authToken=${SENTINEL}`,
        'infra/terraform.tfstate': `{"secret":"${SENTINEL}"}`,
        '.aws/credentials': `aws_secret_access_key=${SENTINEL}`,
        '.env': `TOKEN=${SENTINEL}`,
        'src/a.ts': 'const a = 1;',
    };

    it.each(['.npmrc', 'infra/terraform.tfstate', '.aws/credentials', '.env'])(
        'refuses to read %s and never reaches the sandbox',
        async (file) => {
            const { rc, calls } = fakeSandbox(files);
            const recorder = new DataManifestRecorder();
            const guarded = guardRemoteCommands(rc, recorder);
            expect(await guarded.read(file, 0, 0)).toBe(deepScanRefusal(file));
            expect(calls.read).toBe(0);
            // Unguarded, the same call returns the content.
            expect(await rc.read(file, 0, 0)).toContain(SENTINEL);
            expect(recorder.snapshot().refused[0].path).toBe(file);
        },
    );

    it('refuses a search scoped to a denied file', async () => {
        const { rc, calls } = fakeSandbox(files);
        const guarded = guardRemoteCommands(rc, new DataManifestRecorder());
        expect(await guarded.grep('x', '.npmrc')).toBe(
            deepScanRefusal('.npmrc'),
        );
        expect(calls.grep).toBe(0);
    });

    it('drops the lines of denied files from grep and exec output', async () => {
        const { rc } = fakeSandbox(files);
        const recorder = new DataManifestRecorder();
        const guarded = guardRemoteCommands(rc, recorder);
        expect(await guarded.grep('x', '.')).toBe('src/a.ts:3:x');
        expect((await guarded.exec!('rg -n x .')).stdout).toBe('src/a.ts:3:x');
        expect(await rc.grep('x', '.')).toContain(SENTINEL);
    });

    it('refuses a command that names a denied file', async () => {
        const { rc, calls } = fakeSandbox(files);
        const guarded = guardRemoteCommands(rc, new DataManifestRecorder());
        const out = await guarded.exec!('cat .npmrc');
        expect(out.exitCode).toBe(1);
        expect(out.stdout).toContain('credential file');
        expect(calls.exec).toBe(0);
    });

    it('lists names and reads ordinary files', async () => {
        const { rc } = fakeSandbox(files);
        const recorder = new DataManifestRecorder();
        const guarded = guardRemoteCommands(rc, recorder);
        expect(await guarded.listDir('.', 1)).toContain('.npmrc');
        expect(await guarded.read('src/a.ts', 0, 0)).toBe('const a = 1;');
        expect(recorder.snapshot().paths[0]).toMatchObject({
            path: 'src/a.ts',
            bytes: 12,
        });
    });

    it('holds no file text in the record', async () => {
        const { rc } = fakeSandbox(files);
        const recorder = new DataManifestRecorder();
        const guarded = guardRemoteCommands(rc, recorder);
        await guarded.read('.npmrc', 0, 0);
        await guarded.read('src/a.ts', 0, 0);
        await guarded.grep('x', '.');
        await guarded.exec!('rg x .');
        expect(JSON.stringify(recorder.snapshot())).not.toContain(SENTINEL);
    });

    it('names the repository of a linked clone root', async () => {
        const { rc } = fakeSandbox(files);
        const recorder = new DataManifestRecorder();
        const guarded = guardRemoteCommands(rc, recorder, (root) =>
            root === '/clones/api' ? 'acme/api' : undefined,
        );
        await guarded.read('src/a.ts', 0, 0, '/clones/api');
        await guarded.read('.npmrc', 0, 0, '/clones/api');
        const m = recorder.snapshot();
        expect(m.paths[0].repo).toBe('acme/api');
        expect(m.refused[0].repo).toBe('acme/api');
    });
});

describe('bulk data kept out of lens search results', () => {
    const dataset = 'scripts/security-benchmark/dataset.json';
    const bigLine = `${dataset}:1:${'x'.repeat(17_000)}`;

    function sandboxWith(stdout: string, files: Record<string, string> = {}) {
        const { rc } = fakeSandbox(files);
        rc.exec = async () => ({ stdout, stderr: '', exitCode: 0 });
        rc.grep = async () => stdout;
        return rc;
    }

    it('drops a 17 KB dataset line, keeps the code line and says so', async () => {
        const rc = sandboxWith([bigLine, 'apps/api/src/a.ts:3:x'].join('\n'));
        const recorder = new DataManifestRecorder();
        const guarded = guardRemoteCommands(rc, recorder);
        const out = (await guarded.exec!('rg -n x .')).stdout;
        expect(out).not.toContain('xxxx');
        expect(out).toContain('apps/api/src/a.ts:3:x');
        expect(out).toContain(
            'kodus: 1 lines from 1 data files left out (large data, lockfiles, minified bundles). Read a file directly to see its head.',
        );
        const m = recorder.snapshot();
        expect(m.paths.map((p) => p.path)).toEqual(['apps/api/src/a.ts']);
        expect(m.leftOut).toMatchObject({ lines: 1, paths: 1 });
        expect(m.leftOut!.bytes).toBe(Buffer.byteLength(bigLine) + 1);
        expect(JSON.stringify(m)).not.toContain('xxxx');
        // The same holds for the search tool.
        const viaGrep = await guardRemoteCommands(
            sandboxWith(bigLine),
            new DataManifestRecorder(),
        ).grep('x', '.');
        expect(viaGrep).toContain('left out');
        expect(viaGrep).not.toContain('xxxx');
    });

    it('sorts bulk from app code by path and line length', () => {
        expect(leavesOutSearchLine('package-lock.json', 40)).toBe(true);
        expect(leavesOutSearchLine('web/pnpm-lock.yaml', 10)).toBe(true);
        expect(leavesOutSearchLine('dist/app.min.js', 5000)).toBe(true);
        expect(leavesOutSearchLine('dist/app.js.map', 5000)).toBe(true);
        expect(leavesOutSearchLine('data/x.jsonl', 2500)).toBe(true);
        expect(leavesOutSearchLine('data/x.jsonl', 500)).toBe(false);
        expect(leavesOutSearchLine('package.json', 500)).toBe(false);
        expect(leavesOutSearchLine('docs/openapi.json', 3000)).toBe(false);
        expect(leavesOutSearchLine('evals/a/datasets/x.json', 3000)).toBe(true);
        expect(leavesOutSearchLine('evals/a/datasets/x.json', 300)).toBe(false);
        expect(leavesOutSearchLine('apps/api/src/a.ts', 90_000)).toBe(false);
    });

    it('drops a lockfile line whatever its length and a 5 KB minified line', async () => {
        const rc = sandboxWith(
            [
                'package-lock.json:12:"a": 1',
                `dist/app.min.js:1:${'y'.repeat(5000)}`,
                `package.json:4:${'z'.repeat(500)}`,
                `docs/openapi.json:9:${'w'.repeat(3000)}`,
            ].join('\n'),
        );
        const recorder = new DataManifestRecorder();
        const out = await guardRemoteCommands(rc, recorder).grep('x', '.');
        expect(out).toContain('package.json:4:');
        expect(out).toContain('docs/openapi.json:9:');
        expect(out).not.toContain('package-lock.json:12');
        expect(out).not.toContain('yyyy');
        expect(out).toContain('2 lines from 2 data files left out');
    });

    it('caps a direct read of a data file and passes an app file whole', async () => {
        const big = 'row,' + 'a'.repeat(100) + '\n';
        const files = {
            'evals/investigation/datasets/x.json': big.repeat(30_000),
            'apps/web/package.json': '{"name":"web"}',
        };
        const recorder = new DataManifestRecorder();
        const guarded = guardRemoteCommands(sandboxWith('', files), recorder);
        const head = await guarded.read(
            'evals/investigation/datasets/x.json',
            0,
            0,
        );
        expect(Buffer.byteLength(head)).toBeLessThan(BULK_READ_BYTES + 200);
        expect(head).toContain(
            'kodus: evals/investigation/datasets/x.json is a data file (',
        );
        expect(head).toContain('the first 8 KiB are shown.');
        expect(await guarded.read('apps/web/package.json', 0, 0)).toBe(
            '{"name":"web"}',
        );
        const m = recorder.snapshot();
        expect(
            m.paths.find((p) => p.path.endsWith('x.json'))!.bytes,
        ).toBeLessThan(BULK_READ_BYTES + 200);
    });

    it('checks credentials before bulk data', async () => {
        const rc = sandboxWith('');
        const recorder = new DataManifestRecorder();
        const guarded = guardRemoteCommands(rc, recorder);
        expect(await guarded.read('.npmrc', 0, 0)).toBe(
            deepScanRefusal('.npmrc'),
        );
        expect(recorder.snapshot().refused[0].path).toBe('.npmrc');
        expect(recorder.snapshot().leftOut).toBeUndefined();
        // A credential file that is also under a data directory is refused,
        // not counted as left out.
        const out = await guardRemoteCommands(
            sandboxWith(`evals/datasets/x.tfstate:1:${'k'.repeat(3000)}`),
            recorder,
        ).grep('x', '.');
        expect(out).not.toContain('kkkk');
        expect(recorder.snapshot().leftOut).toBeUndefined();
        expect(isBulkDataPath('evals/datasets/x.tfstate')).toBe(false);
    });

    it('keeps the left-out record across jobs and names at most 50 paths', () => {
        const recorder = new DataManifestRecorder();
        recorder.leaveOut(
            Array.from({ length: 70 }, (_, i) => ({
                path: `evals/datasets/d${i}.jsonl`,
                bytes: 10,
            })),
        );
        const m = recorder.snapshot();
        expect(m.leftOut).toMatchObject({ lines: 70, paths: 70, bytes: 700 });
        expect(m.leftOut!.names).toHaveLength(50);
        const again = DataManifestRecorder.from(m);
        again.leaveOut([{ path: 'evals/datasets/d0.jsonl', bytes: 5 }]);
        expect(again.snapshot().leftOut).toMatchObject({ lines: 71 });
    });

    it('measures the rule on the shapes of a real scan: data paths out, app paths kept', () => {
        // Paths and byte counts only. 34 datasets, 3 lockfiles, app files.
        const dataBytes: Array<[number, number]> = [
            [2369482, 137],
            [1862589, 20],
            [1639427, 97],
            [1538897, 30],
            [1283587, 35],
            [1246616, 30],
            [1089922, 36],
            [983608, 20],
            [963788, 10],
            [837092, 22],
            [754799, 15],
            [692097, 56],
            [526038, 20],
            [510175, 173],
            [488915, 25],
            [416213, 21],
            [352584, 15],
            [347458, 10],
            [330822, 27],
            [237911, 5],
            [229164, 26],
            [219906, 15],
            [196686, 15],
            [138923, 5],
            [113553, 5],
            [111900, 10],
            [99183, 5],
            [94153, 5],
            [62425, 5],
            [57659, 5],
            [43220, 5],
            [40433, 5],
            [32282, 5],
            [17344, 5],
        ];
        const paths: Array<[string, number, number]> = [
            ...dataBytes.map(([b, r], i): [string, number, number] => [
                i === 0
                    ? 'scripts/security-benchmark/dataset.json'
                    : `evals/set${i}/datasets/d.json`,
                b,
                r,
            ]),
            ['apps/a/package-lock.json', 4358, 20],
            ['pnpm-lock.yaml', 3788, 71],
            ['apps/b/yarn.lock', 1027, 9],
            ['apps/cell/cmd/egress/main.go', 577_993, 1598],
            ['apps/api/src/big.ts', 12_000_000, 40_000],
            ['apps/api/src/other.ts', 13_940_178, 60_000],
        ];
        const total = paths.reduce((s, [, b]) => s + b, 0);
        expect(total).toBe(46_456_195);
        let removed = 0;
        let removedPaths = 0;
        for (const [p, b, r] of paths) {
            if (leavesOutSearchLine(p, b / r)) {
                removed += b;
                removedPaths++;
            }
        }
        expect(removedPaths).toBe(37);
        expect(removed).toBe(19_938_024);
        expect(removed / total).toBeGreaterThanOrEqual(0.4);
    });
});

describe('through the real lens tools', () => {
    let dir: string;
    beforeEach(() => {
        dir = fs.realpathSync(
            fs.mkdtempSync(path.join(os.tmpdir(), 'kodus-manifest-')),
        );
        fs.mkdirSync(path.join(dir, 'infra'));
        fs.mkdirSync(path.join(dir, '.aws'));
        fs.writeFileSync(path.join(dir, '.npmrc'), `token=${SENTINEL}\n`);
        fs.writeFileSync(
            path.join(dir, 'infra/terraform.tfstate'),
            `{"k":"${SENTINEL}"}\n`,
        );
        fs.writeFileSync(
            path.join(dir, '.aws/credentials'),
            `key=${SENTINEL}\n`,
        );
        fs.writeFileSync(path.join(dir, 'a.ts'), 'one\ntwo\n');
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    const commands = () =>
        (new LocalSandboxService({} as any) as any).buildRemoteCommands(dir);

    it.each(['.npmrc', 'infra/terraform.tfstate', '.aws/credentials'])(
        'readFile refuses %s on the plain commands (the code review) and on the guarded ones',
        async (file) => {
            const plain = buildAgentTools(commands());
            const plainOut = String(
                await plain.readFile.execute({ path: file }),
            );
            expect(plainOut).not.toContain(SENTINEL);
            expect(plainOut).toContain('secret file');
            const recorder = new DataManifestRecorder();
            const guarded = buildAgentTools(
                guardRemoteCommands(commands(), recorder),
            );
            const out = String(await guarded.readFile.execute({ path: file }));
            expect(out).not.toContain(SENTINEL);
            // The shared guard answers before the sandbox command runs, so
            // this read never reaches the recorder (as with .env files).
            expect(out).toContain('secret file');
        },
    );

    it('reads an ordinary file and records its bytes', async () => {
        const recorder = new DataManifestRecorder();
        const tools = buildAgentTools(
            guardRemoteCommands(commands(), recorder),
        );
        expect(
            String(await tools.readFile.execute({ path: 'a.ts' })),
        ).toContain('1: one');
        expect(recorder.snapshot().paths[0].path).toBe('a.ts');
    });
});

describe('sensitiveFileKind', () => {
    // One real name per glob of the extra list.
    const sample: Record<string, string> = {
        '**/.npmrc': '.npmrc',
        '**/.pypirc': '.pypirc',
        '**/.netrc': '.netrc',
        '**/_netrc': '_netrc',
        '**/.git-credentials': '.git-credentials',
        '**/.pgpass': '.pgpass',
        '**/.htpasswd': '.htpasswd',
        '**/.vault-token': '.vault-token',
        '**/*.tfstate': 'infra/prod.tfstate',
        '**/*.tfstate.*': 'infra/prod.tfstate.backup',
        '**/*.tfvars': 'infra/prod.tfvars',
        '**/*.tfvars.json': 'infra/prod.tfvars.json',
        '**/kubeconfig': 'deploy/kubeconfig',
        '**/kubeconfig.*': 'deploy/kubeconfig.prod',
        '**/.kube/config': 'a/.kube/config',
        '**/.aws/credentials': '.aws/credentials',
        '**/.docker/config.json': '.docker/config.json',
        '**/.config/gcloud/**': '.config/gcloud/legacy/x.db',
        '**/application_default_credentials.json':
            'application_default_credentials.json',
        '**/*service-account*.json': 'keys/my-service-account.json',
        '**/*serviceaccount*.json': 'keys/myserviceaccount.json',
        '**/*.kdbx': 'vault/team.kdbx',
    };
    it('maps every glob of the extra list to a kind; a new glob without one falls back', () => {
        for (const glob of DEEP_SCAN_EXTRA_SECRET_GLOBS) {
            expect(sample[glob]).toBeDefined();
            const kind = sensitiveFileKind(sample[glob]);
            expect(kind).toBeDefined();
            expect(kind).toBe(EXTRA_GLOB_KINDS[glob] ?? SENSITIVE_KIND_OTHER);
        }
        expect(SENSITIVE_KIND_OTHER).toBe('Other credential file');
        for (const glob of Object.keys(EXTRA_GLOB_KINDS))
            expect(DEEP_SCAN_EXTRA_SECRET_GLOBS).toContain(glob);
    });
    it('exempts templates and leaves the shared list (.env) alone', () => {
        expect(sensitiveFileKind('infra/prod.tfvars.example')).toBeUndefined();
        expect(sensitiveFileKind('.npmrc.sample')).toBeUndefined();
        expect(sensitiveFileKind('.env')).toBeUndefined();
        expect(sensitiveFileKind('src/app.ts')).toBeUndefined();
    });
});
