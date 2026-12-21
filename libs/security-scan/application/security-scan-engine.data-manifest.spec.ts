// No test reaches a real model: no managed key is found.
jest.mock('@libs/llm/managed-slot', () => {
    const actual = jest.requireActual('@libs/llm/managed-slot');
    return { ...actual, hasManagedModelKey: jest.fn(() => false) };
});
jest.mock('@libs/common/utils/document', () => {
    const actual = jest.requireActual('@libs/common/utils/document');
    return { ...actual, buildPlatformEmbedder: jest.fn(() => null) };
});

import { ScanBudgetMeter } from '../domain/budget-meter';
import { DataManifestRecorder } from '../domain/data-manifest';
import { SecurityScanEngine } from './security-scan-engine';

const SENTINEL = 'sentinel-token-9f3a';

const FILES: Record<string, string> = {
    'src/a.ts': 'line one\nline two\nline three\nline four',
    'package.json': '{"name":"shop"}',
    '.npmrc': `//registry.example.test/:_authToken=${SENTINEL}`,
    'infra/terraform.tfstate': `{"secret":"${SENTINEL}"}`,
    '.aws/credentials': `aws_secret_access_key=${SENTINEL}`,
};

function sandbox() {
    const remoteCommands = {
        grep: jest.fn(async () =>
            [`.npmrc:1:_authToken=${SENTINEL}`, 'src/a.ts:3:x'].join('\n'),
        ),
        read: jest.fn(async (path: string) => {
            if (FILES[path] === undefined) throw new Error('No such file');
            return FILES[path];
        }),
        listDir: jest.fn(async () => ''),
        exec: jest.fn(async (command: string) => ({
            stdout: command.includes('ls-files')
                ? 'src/a.spec.ts\nsrc/b.test.ts\ninfra/prod.tfvars'
                : '',
            stderr: '',
            exitCode: 0,
        })),
    };
    return {
        type: 'local',
        repoDir: '/repo',
        remoteCommands,
        run: jest.fn(async (command: string) => {
            if (command.includes('ls-files -z'))
                return { stdout: Object.keys(FILES).join('\0'), exitCode: 0 };
            if (command.includes('rev-parse HEAD'))
                return { stdout: 'abc123\n', exitCode: 0 };
            return { stdout: '', exitCode: 0 };
        }),
        cleanup: jest.fn(),
    } as any;
}

const params = (recorder: DataManifestRecorder, sbx: any) =>
    ({
        organizationId: 'org-1',
        repositoryId: 'repo-1',
        repositoryFullName: 'acme/shop',
        model: { modelName: 'm' },
        maxUnits: 10,
        reproduce: false,
        sandbox: sbx,
        dataManifest: recorder,
        meter: new ScanBudgetMeter({ maxUsd: 100 }, {
            input: { default: 1e-6 },
            output: { default: 1e-6 },
            cacheRead: { default: 1e-7 },
            cacheWrite: { default: 1e-6 },
        } as any),
    }) as any;

describe('SecurityScanEngine data record', () => {
    it('hands the lenses commands that refuse credential files the shared list misses', async () => {
        const sbx = sandbox();
        const recorder = new DataManifestRecorder();
        const runLens = jest.fn(async () => ({
            findings: { reasoning: '', suggestions: [] },
            finishReason: 'completed',
        }));
        const engine = new SecurityScanEngine({
            runLens: runLens as any,
            llm: jest.fn(async () => ({
                units: [
                    {
                        file: 'src/a.ts',
                        relatedFiles: [],
                        classes: ['authz'],
                        priority: 90,
                        reason: 'r',
                    },
                ],
            })) as any,
            collectSurface: jest.fn(async (grep: any) => {
                await grep('x', '.');
                return {
                    languages: ['typescript'],
                    hits: [
                        {
                            file: 'src/a.ts',
                            line: 1,
                            text: 'x',
                            patternId: 'p',
                            role: 'entry_point',
                            language: 'typescript',
                        },
                    ],
                    files: {
                        'src/a.ts': {
                            entryPoints: 1,
                            authChecks: 0,
                            sinks: 0,
                            classes: [],
                        },
                    },
                    errors: [],
                };
            }) as any,
        });
        await engine.run(params(recorder, sbx));
        expect(runLens).toHaveBeenCalled();
        const secrets = (runLens.mock.calls as any)[0][1];
        for (const file of [
            '.npmrc',
            'infra/terraform.tfstate',
            '.aws/credentials',
        ]) {
            sbx.remoteCommands.read.mockClear();
            const out = await secrets.remoteCommands.read(file, 0, 0);
            expect(out).toContain('credential file');
            expect(out).not.toContain(SENTINEL);
            expect(sbx.remoteCommands.read).not.toHaveBeenCalled();
        }
        // The surface search the lenses read as leads is filtered and recorded.
        const m = recorder.snapshot();
        expect(m.refused.map((r) => r.path)).toEqual(
            expect.arrayContaining([
                '.npmrc',
                'infra/terraform.tfstate',
                '.aws/credentials',
            ]),
        );
        expect(m.paths.map((p) => p.path)).toContain('src/a.ts');
        expect(JSON.stringify(m)).not.toContain(SENTINEL);
    });

    it('records the snippet of a file read for a prompt, not the whole file', async () => {
        const sbx = sandbox();
        const recorder = new DataManifestRecorder();
        const engine = new SecurityScanEngine();
        const out = await (engine as any).readAround(
            params(recorder, sbx),
            'src/a.ts',
            2,
            2,
            0,
        );
        expect(out.snippet).toBe('2: line two');
        const m = recorder.snapshot();
        expect(m.paths).toEqual([
            {
                path: 'src/a.ts',
                bytes: Buffer.byteLength('2: line two'),
                reads: 1,
                via: ['snippet'],
            },
        ]);
    });

    it.each(['.npmrc', 'infra/terraform.tfstate'])(
        'never reads %s for a prompt',
        async (file) => {
            const sbx = sandbox();
            const recorder = new DataManifestRecorder();
            const engine = new SecurityScanEngine();
            const out = await (engine as any).readAround(
                params(recorder, sbx),
                file,
                1,
                1,
            );
            expect(out.snippet).toBe('');
            expect(out.whole).toBeUndefined();
            expect(sbx.remoteCommands.read).not.toHaveBeenCalled();
            expect(recorder.snapshot().refused[0].path).toBe(file);
        },
    );

    it('records the manifest and test names a reproduction prompt carries', async () => {
        const sbx = sandbox();
        const recorder = new DataManifestRecorder();
        const engine = new SecurityScanEngine();
        const hints = await (engine as any).testHints(
            params(recorder, sbx),
            'typescript',
        );
        expect(hints).toContain('package.json');
        const m = recorder.snapshot();
        expect(m.paths[0]).toMatchObject({
            path: 'package.json',
            via: ['test-hints'],
        });
        expect(m.totals.unattributedBytes).toBeGreaterThan(0);
        // A test file name that a credential rule would hide is left out.
        expect(hints).toContain('src/a.spec.ts');
        expect(hints).not.toContain('.tfvars');
    });
});
