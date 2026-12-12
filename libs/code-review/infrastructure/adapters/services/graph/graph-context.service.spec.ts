import { execSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import type { FileChange } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import type { IRepositoryService } from '@libs/code-review/domain/contracts/RepositoryService.contract';
import type { SandboxInstance } from '@libs/sandbox/domain/contracts/sandbox.provider';
import type { AstGraphRepository } from '../../repositories/astGraph.repository';
import { GraphContextService } from './graph-context.service';
import { KodusGraphCli } from './kodus-graph-cli';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
    }),
}));

const makeFile = (
    filename: string,
    overrides: Partial<FileChange> = {},
): FileChange =>
    ({
        filename,
        status: 'modified',
        sha: 'abc123',
        content: null,
        additions: 3,
        deletions: 1,
        changes: 4,
        blob_url: '',
        raw_url: '',
        contents_url: '',
        patch: '@@ -1,3 +1,5 @@\n+export const x = 1;',
        ...overrides,
    }) as FileChange;

const makeSandbox = (overrides: Partial<SandboxInstance> = {}) => {
    const run = jest.fn().mockImplementation(async (cmd: string) => {
        if (cmd.includes('which kodus-graph')) {
            return { stdout: '/usr/local/bin/kodus-graph\n0.3.0\n', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
    });

    return {
        type: 'local',
        sandboxId: 'sbx-1',
        repoDir: '/sandbox/repo',
        run,
        readFile: jest
            .fn()
            .mockResolvedValue('<CallGraph><Summary changedFunctions="1" /></CallGraph>'),
        writeFile: jest.fn().mockResolvedValue(undefined),
        cleanup: jest.fn(),
        remoteCommands: { grep: jest.fn(), read: jest.fn(), listDir: jest.fn() },
        ...overrides,
    } as unknown as jest.Mocked<SandboxInstance>;
};

const makeService = () => {
    const astGraphRepo = {
        exportSubgraphJsonString: jest
            .fn()
            .mockResolvedValue('{"nodes":[],"edges":[]}'),
    } as unknown as jest.Mocked<AstGraphRepository>;

    const repositoryService = {
        findById: jest.fn().mockResolvedValue({
            uuid: 'repo-uuid-1',
            astGraphSha: 'base-sha',
        }),
    } as unknown as jest.Mocked<IRepositoryService>;

    const cli = new KodusGraphCli();
    const service = new GraphContextService(
        astGraphRepo,
        repositoryService,
        cli,
    );

    return { service, astGraphRepo, repositoryService, cli };
};

describe('GraphContextService', () => {
    it('builds call graph context for a normal code PR with DB baseline', async () => {
        const { service, astGraphRepo } = makeService();
        const sandbox = makeSandbox();
        const files = [makeFile('src/service.ts')];

        const xml = await service.generateContext(
            sandbox,
            files,
            'repo-uuid-1',
            'main',
        );

        expect(xml).toContain('<CallGraph>');
        expect(astGraphRepo.exportSubgraphJsonString).toHaveBeenCalledWith(
            'repo-uuid-1',
            ['src/service.ts'],
            'base-sha',
        );
        const contextCmd = sandbox.run.mock.calls
            .map(([cmd]) => cmd as string)
            .find((cmd) => cmd.includes('kodus-graph context'));
        expect(contextCmd).toContain("'src/service.ts'");
    });

    it('falls back to legacy flow with baseBranch when DB baseline lookup or export fails', async () => {
        const { service, repositoryService } = makeService();
        repositoryService.findById.mockRejectedValue(
            new Error(
                'column RepositoryModel.ast_graph_merged_during_build does not exist',
            ),
        );
        const sandbox = makeSandbox();
        const files = [makeFile('src/service.ts')];

        const xml = await service.generateContext(
            sandbox,
            files,
            'repo-uuid-1',
            'main',
        );

        expect(xml).toContain('<CallGraph>');
        const cmds = sandbox.run.mock.calls.map(([cmd]) => cmd as string);
        expect(
            cmds.some(
                (cmd) => cmd.includes('git show') && cmd.includes('origin/main'),
            ),
        ).toBe(true);
    });

    it('returns empty string cleanly without running kodus-graph for deleted-only PRs', async () => {
        const { service } = makeService();
        const sandbox = makeSandbox();
        const deletedOnly = [
            makeFile('src/legacy.ts', { status: 'removed' }),
            makeFile('src/old-helper.py', { status: 'removed' }),
        ];

        await expect(
            service.generateContext(sandbox, deletedOnly, 'repo-uuid-1', 'main'),
        ).resolves.toBe('');
        await expect(
            service.generateContextLegacy(sandbox, deletedOnly, 'main'),
        ).resolves.toBe('');

        expect(sandbox.run).not.toHaveBeenCalled();
        expect(sandbox.readFile).not.toHaveBeenCalled();
    });

    it('returns empty string cleanly without running kodus-graph for non-code-only PRs', async () => {
        const { service } = makeService();
        const sandbox = makeSandbox();
        const docsOnly = [
            makeFile('README.md'),
            makeFile('package.json'),
            makeFile('pnpm-lock.yaml'),
            makeFile('assets/logo.png'),
            makeFile('Dockerfile'),
            makeFile('docs.ts/README'),
        ];

        await expect(
            service.generateContext(sandbox, docsOnly, 'repo-uuid-1', 'main'),
        ).resolves.toBe('');
        await expect(
            service.generateContextLegacy(sandbox, docsOnly, 'main'),
        ).resolves.toBe('');

        expect(sandbox.run).not.toHaveBeenCalled();
    });

    it('returns empty string cleanly for empty changedFiles', async () => {
        const { service } = makeService();
        const sandbox = makeSandbox();

        await expect(
            service.generateContext(sandbox, [], 'repo-uuid-1', 'main'),
        ).resolves.toBe('');
        await expect(
            service.generateContextLegacy(sandbox, [], 'main'),
        ).resolves.toBe('');

        expect(sandbox.run).not.toHaveBeenCalled();
    });

    it('handles renamed files without leaving stale pre-rename symbols in the DB or git baseline (#49)', async () => {
        const { service, astGraphRepo } = makeService();
        astGraphRepo.exportSubgraphJsonString.mockResolvedValue(
            JSON.stringify({
                schema_version: '1.0',
                nodes: [
                    {
                        kind: 'Function',
                        name: 'greet',
                        qualified_name: 'src/old-name.ts::greet',
                        file_path: 'src/old-name.ts',
                        line_start: 1,
                        line_end: 3,
                    },
                    {
                        kind: 'Function',
                        name: 'caller',
                        qualified_name: 'src/caller.ts::caller',
                        file_path: 'src/caller.ts',
                        line_start: 1,
                        line_end: 3,
                    },
                ],
                edges: [
                    {
                        kind: 'CALLS',
                        source_qualified: 'src/caller.ts::caller',
                        target_qualified: 'src/old-name.ts::greet',
                        file_path: 'src/caller.ts',
                        line: 2,
                    },
                    {
                        kind: 'CALLS',
                        source_qualified: 'src/old-name.ts::greet',
                        target_qualified: 'src/helper.ts::fmt',
                        file_path: 'src/old-name.ts',
                        line: 2,
                    },
                ],
            }),
        );
        const sandbox = makeSandbox();
        const renamed = [
            makeFile('src/new-name.ts', {
                status: 'renamed',
                previous_filename: 'src/old-name.ts',
            }),
        ];

        await service.generateContext(sandbox, renamed, 'repo-uuid-1', 'main');

        expect(astGraphRepo.exportSubgraphJsonString).toHaveBeenCalledWith(
            'repo-uuid-1',
            ['src/new-name.ts', 'src/old-name.ts'],
            'base-sha',
        );
        const baseGraphWrite = sandbox.writeFile.mock.calls.find(([p]) =>
            (p as string).endsWith('base-graph.json'),
        );
        expect(baseGraphWrite).toBeDefined();
        const writtenBaseGraph = JSON.parse(baseGraphWrite![1] as string);
        expect(
            writtenBaseGraph.nodes.map((n: any) => n.file_path),
        ).not.toContain('src/old-name.ts');
        expect(
            writtenBaseGraph.edges.some(
                (e: any) =>
                    e.file_path === 'src/old-name.ts' ||
                    e.source_qualified === 'src/old-name.ts::greet' ||
                    e.target_qualified === 'src/old-name.ts::greet',
            ),
        ).toBe(false);
        expect(writtenBaseGraph.nodes.map((n: any) => n.file_path)).toContain(
            'src/caller.ts',
        );

        const contextCmd = sandbox.run.mock.calls
            .map(([cmd]) => cmd as string)
            .find((cmd) => cmd.includes('kodus-graph context'));
        expect(contextCmd).toContain("'src/new-name.ts'");
        expect(contextCmd).not.toContain("'src/old-name.ts'");

        sandbox.run.mockClear();
        sandbox.writeFile.mockClear();
        await service.generateContextLegacy(sandbox, renamed, 'main');

        const gitShowCmd = sandbox.run.mock.calls
            .map(([cmd]) => cmd as string)
            .find((cmd) => cmd.includes('git show'));
        expect(gitShowCmd ?? '').not.toContain("'src/old-name.ts'");
        const diffWrite = sandbox.writeFile.mock.calls.find(([p]) =>
            (p as string).endsWith('pr.diff'),
        );
        expect(diffWrite?.[1]).toContain('--- a/src/old-name.ts');
        expect(diffWrite?.[1]).toContain('+++ b/src/new-name.ts');
    });

    it('filters removed and non-code files out of both head CLI args and git base extraction on mixed PRs (#49)', async () => {
        const { service } = makeService();
        const sandbox = makeSandbox();
        const mixed = [
            makeFile('src/deleted.ts', { status: 'removed' }),
            makeFile('src/active.ts', { status: 'modified' }),
            makeFile('README.md', { status: 'modified' }),
        ];

        const xml = await service.generateContextLegacy(sandbox, mixed, 'main');

        expect(xml).toContain('<CallGraph>');
        const contextCmd = sandbox.run.mock.calls
            .map(([cmd]) => cmd as string)
            .find((cmd) => cmd.includes('kodus-graph context'));
        expect(contextCmd).toContain("'src/active.ts'");
        expect(contextCmd).not.toContain("'src/deleted.ts'");
        expect(contextCmd).not.toContain("'README.md'");

        const gitShowCmd = sandbox.run.mock.calls
            .map(([cmd]) => cmd as string)
            .find((cmd) => cmd.includes('git show'));
        expect(gitShowCmd).toContain("'src/active.ts'");
        expect(gitShowCmd).not.toContain("'src/deleted.ts'");
        expect(gitShowCmd).not.toContain("'README.md'");
    });

    it('guards mkdir in buildBaseGraphFromGit so root-level files do not create conflicting directories', async () => {
        const { service } = makeService();
        const sandbox = makeSandbox();
        const files = [makeFile('index.ts')];

        await service.generateContextLegacy(sandbox, files, 'main');

        const gitShowCmd = sandbox.run.mock.calls
            .map(([cmd]) => cmd as string)
            .find((cmd) => cmd.includes('git show'));
        expect(gitShowCmd).toBeDefined();
        expect(gitShowCmd).toContain('case "$f" in */*)');
    });

    it('propagates clear causes for genuine CLI failures on code PRs', async () => {
        const { service } = makeService();
        const files = [makeFile('src/app.ts')];

        // 1. kodus-graph install failure
        const installFailSandbox = makeSandbox({
            run: jest
                .fn()
                .mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0 })
                .mockResolvedValueOnce({
                    stdout: '',
                    stderr: 'network error',
                    exitCode: 1,
                }),
        });
        await expect(
            service.generateContextLegacy(installFailSandbox, files),
        ).rejects.toThrow('kodus-graph install failed (exit=1)');

        // 2. kodus-graph context non-zero exit
        const contextFailSandbox = makeSandbox({
            run: jest.fn().mockImplementation(async (cmd: string) => {
                if (cmd.includes('which kodus-graph')) {
                    return {
                        stdout: '/usr/local/bin/kodus-graph\n0.3.0\n',
                        stderr: '',
                        exitCode: 0,
                    };
                }
                if (cmd.includes('kodus-graph context')) {
                    return {
                        stdout: '',
                        stderr: 'panic: syntax tree overflow',
                        exitCode: 2,
                    };
                }
                return { stdout: '', stderr: '', exitCode: 0 };
            }),
        });
        await expect(
            service.generateContextLegacy(contextFailSandbox, files),
        ).rejects.toThrow('kodus-graph context failed (exit=2)');

        // 3. kodus-graph context timeout
        const contextTimeoutSandbox = makeSandbox({
            run: jest.fn().mockImplementation(async (cmd: string) => {
                if (cmd.includes('which kodus-graph')) {
                    return {
                        stdout: '/usr/local/bin/kodus-graph\n0.3.0\n',
                        stderr: '',
                        exitCode: 0,
                    };
                }
                if (cmd.includes('kodus-graph context')) {
                    throw Object.assign(
                        new Error('Command timed out after 60000ms'),
                        { name: 'TimeoutError' },
                    );
                }
                return { stdout: '', stderr: '', exitCode: 0 };
            }),
        });
        await expect(
            service.generateContextLegacy(contextTimeoutSandbox, files),
        ).rejects.toThrow('kodus-graph context timed out');

        // 4. context.xml unreadable after exit 0
        const unreadableSandbox = makeSandbox({
            readFile: jest.fn().mockRejectedValue(new Error('ENOENT')),
        });
        await expect(
            service.generateContextLegacy(unreadableSandbox, files),
        ).rejects.toThrow('context.xml could not be read');
    });

    it('preserves a renamed-away path in base graph when another file renames into it (swap/reuse) (#49)', async () => {
        const { service, astGraphRepo } = makeService();
        astGraphRepo.exportSubgraphJsonString.mockResolvedValue(
            JSON.stringify({
                schema_version: '1.0',
                nodes: [
                    {
                        kind: 'Function',
                        name: 'alpha',
                        qualified_name: 'src/a.ts::alpha',
                        file_path: 'src/a.ts',
                    },
                    {
                        kind: 'Function',
                        name: 'beta',
                        qualified_name: 'src/b.ts::beta',
                        file_path: 'src/b.ts',
                    },
                ],
                edges: [],
            }),
        );
        const sandbox = makeSandbox();
        // src/a.ts -> src/c.ts, while src/b.ts -> src/a.ts: src/a.ts still exists at HEAD, src/b.ts does not.
        const swap = [
            makeFile('src/c.ts', {
                status: 'renamed',
                previous_filename: 'src/a.ts',
            }),
            makeFile('src/a.ts', {
                status: 'renamed',
                previous_filename: 'src/b.ts',
            }),
        ];

        await service.generateContext(sandbox, swap, 'repo-uuid-1', 'main');

        const baseGraphWrite = sandbox.writeFile.mock.calls.find(([p]) =>
            (p as string).endsWith('base-graph.json'),
        );
        const writtenBaseGraph = JSON.parse(baseGraphWrite![1] as string);
        expect(writtenBaseGraph.nodes.map((n: any) => n.file_path)).toEqual([
            'src/a.ts',
        ]);
    });

    it('keeps a reused path in legacy git base extraction when a.ts is renamed to b.ts and a new added a.ts reuses it (#49)', async () => {
        const { service } = makeService();
        const sandbox = makeSandbox();
        const reused = [
            makeFile('src/b.ts', {
                status: 'renamed',
                previous_filename: 'src/a.ts',
            }),
            makeFile('src/a.ts', {
                status: 'added',
            }),
        ];

        await service.generateContextLegacy(sandbox, reused, 'main');

        const gitShowCmd = sandbox.run.mock.calls
            .map(([cmd]) => cmd as string)
            .find((cmd) => cmd.includes('git show'));
        expect(gitShowCmd).toContain("'src/a.ts'");
    });

    it('strips pipeline-removed file paths passed via removedFilePaths from the DB base graph (#49)', async () => {
        const { service, astGraphRepo } = makeService();
        astGraphRepo.exportSubgraphJsonString.mockResolvedValue(
            JSON.stringify({
                schema_version: '1.0',
                nodes: [
                    {
                        kind: 'Function',
                        name: 'caller',
                        qualified_name: 'src/caller.ts::caller',
                        file_path: 'src/caller.ts',
                    },
                    {
                        kind: 'Function',
                        name: 'deadHelper',
                        qualified_name: 'src/deleted.ts::deadHelper',
                        file_path: 'src/deleted.ts',
                    },
                ],
                edges: [
                    {
                        kind: 'CALLS',
                        source_qualified: 'src/caller.ts::caller',
                        target_qualified: 'src/deleted.ts::deadHelper',
                        file_path: 'src/caller.ts',
                    },
                ],
            }),
        );
        const sandbox = makeSandbox();

        await service.generateContext(
            sandbox,
            [makeFile('src/caller.ts')],
            'repo-uuid-1',
            'main',
            ['src/deleted.ts'],
        );

        const baseGraphWrite = sandbox.writeFile.mock.calls.find(([p]) =>
            (p as string).endsWith('base-graph.json'),
        );
        const writtenBaseGraph = JSON.parse(baseGraphWrite![1] as string);
        expect(writtenBaseGraph.nodes.map((n: any) => n.file_path)).toEqual([
            'src/caller.ts',
        ]);
        expect(writtenBaseGraph.edges).toEqual([]);
    });

    const bunKodusGraphBin = join(homedir(), '.bun', 'bin', 'kodus-graph');
    const itWithKodusGraph = existsSync(bunKodusGraphBin) ? it : it.skip;

    itWithKodusGraph(
        'produces zero stale pre-rename nodes when exercised against real kodus-graph CLI (#49)',
        async () => {
            const dir = mkdtempSync(join(tmpdir(), 'kodus-graph-rename-'));
        try {
            mkdirSync(join(dir, 'src'), { recursive: true });
            writeFileSync(
                join(dir, 'src/old-name.ts'),
                'export function greet(name: string) { return `hi ${name}`; }\n',
            );
            writeFileSync(
                join(dir, 'src/caller.ts'),
                'import { greet } from "./old-name";\nexport function run() { return greet("world"); }\n',
            );
            const env = {
                ...process.env,
                PATH: `${join(homedir(), '.bun', 'bin')}:${process.env.PATH ?? ''}`,
            };
            execSync(
                'kodus-graph parse --files src/old-name.ts src/caller.ts --repo-dir . --out db-base.json',
                { cwd: dir, env, stdio: 'pipe' },
            );
            const dbSubgraphJson = readFileSync(
                join(dir, 'db-base.json'),
                'utf8',
            );

            // Simulate HEAD after rename + caller update
            rmSync(join(dir, 'src/old-name.ts'));
            writeFileSync(
                join(dir, 'src/new-name.ts'),
                'export function greet(name: string) { return `hello ${name}`; }\n',
            );
            writeFileSync(
                join(dir, 'src/caller.ts'),
                'import { greet } from "./new-name";\nexport function run() { return greet("world"); }\n',
            );

            const { service, astGraphRepo } = makeService();
            astGraphRepo.exportSubgraphJsonString.mockResolvedValue(
                dbSubgraphJson,
            );
            const realSandbox = {
                type: 'local',
                sandboxId: 'local-real',
                repoDir: dir,
                run: async (cmd: string) => {
                    try {
                        const stdout = execSync(cmd, {
                            cwd: dir,
                            env,
                            encoding: 'utf8',
                            stdio: ['pipe', 'pipe', 'pipe'],
                        });
                        return { stdout, stderr: '', exitCode: 0 };
                    } catch (err: any) {
                        return {
                            stdout: String(err.stdout ?? ''),
                            stderr: String(err.stderr ?? ''),
                            exitCode:
                                typeof err.status === 'number' ? err.status : 1,
                        };
                    }
                },
                readFile: async (filePath: string) =>
                    readFileSync(filePath, 'utf8'),
                writeFile: async (filePath: string, content: string) => {
                    mkdirSync(filePath.slice(0, filePath.lastIndexOf('/')), {
                        recursive: true,
                    });
                    writeFileSync(filePath, content, 'utf8');
                },
                cleanup: jest.fn(),
                remoteCommands: {
                    grep: jest.fn(),
                    read: jest.fn(),
                    listDir: jest.fn(),
                },
            } as unknown as SandboxInstance;

            const changed = [
                makeFile('src/new-name.ts', {
                    status: 'renamed',
                    previous_filename: 'src/old-name.ts',
                    patch: '@@ -1 +1 @@\n-export function greet(name: string) { return `hi ${name}`; }\n+export function greet(name: string) { return `hello ${name}`; }',
                }),
                makeFile('src/caller.ts', {
                    status: 'modified',
                    patch: '@@ -1 +1 @@\n-import { greet } from "./old-name";\n+import { greet } from "./new-name";',
                }),
            ];

            const xml = await service.generateContext(
                realSandbox,
                changed,
                'repo-uuid-1',
                'main',
            );

            expect(xml).toContain('<CallGraph>');
            expect(xml).not.toContain('src/old-name.ts');

            // Also verify the JSON merged graph produced from the sanitized base-graph.json has 0 stale nodes.
            execSync(
                'kodus-graph context --files src/new-name.ts src/caller.ts --graph .kodus-graph/base-graph.json --repo-dir . --format json --out .kodus-graph/merged-check.json',
                { cwd: dir, env, stdio: 'pipe' },
            );
            const merged = JSON.parse(
                readFileSync(
                    join(dir, '.kodus-graph/merged-check.json'),
                    'utf8',
                ),
            );
            const mergedPaths = new Set(
                merged.graph.nodes.map((n: any) => n.file_path),
            );
            expect(mergedPaths.has('src/old-name.ts')).toBe(false);
            expect(mergedPaths.has('src/new-name.ts')).toBe(true);
            expect(mergedPaths.has('src/caller.ts')).toBe(true);
            expect(
                merged.graph.edges.some(
                    (e: any) =>
                        e.file_path === 'src/old-name.ts' ||
                        String(e.source_qualified ?? '').startsWith(
                            'src/old-name.ts::',
                        ) ||
                        String(e.target_qualified ?? '').startsWith(
                            'src/old-name.ts::',
                        ),
                ),
            ).toBe(false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
