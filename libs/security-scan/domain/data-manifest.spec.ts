import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { buildAgentTools } from '@libs/code-review/infrastructure/agents/engine/agent-tools.factory';
import { LocalSandboxService } from '@libs/sandbox/infrastructure/providers/local-sandbox.service';

import {
    DataManifestRecorder,
    DEEP_SCAN_EXTRA_SECRET_GLOBS,
    deepScanRefusal,
    deniedPathInCommand,
    guardRemoteCommands,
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
        'readFile returns a refusal for %s on the guarded commands, the content on the plain ones',
        async (file) => {
            const plain = buildAgentTools(commands());
            expect(
                String(await plain.readFile.execute({ path: file })),
            ).toContain(SENTINEL);
            const recorder = new DataManifestRecorder();
            const guarded = buildAgentTools(
                guardRemoteCommands(commands(), recorder),
            );
            const out = String(await guarded.readFile.execute({ path: file }));
            expect(out).not.toContain(SENTINEL);
            expect(out).toContain('credential file');
            expect(recorder.snapshot().refused.map((r) => r.path)).toEqual([
                file,
            ]);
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
