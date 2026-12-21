import { Test, TestingModule } from '@nestjs/testing';
import { GraphContextService } from '@libs/code-review/infrastructure/adapters/services/graph/graph-context.service';
import { KodusGraphCli } from '@libs/code-review/infrastructure/adapters/services/graph/kodus-graph-cli';
import { AstGraphRepository } from '@libs/code-review/infrastructure/adapters/repositories/astGraph.repository';
import {
    IRepositoryService,
    REPOSITORY_SERVICE_TOKEN,
} from '@libs/code-review/domain/contracts/RepositoryService.contract';
import { SandboxInstance } from '@libs/sandbox/domain/contracts/sandbox.provider';
import type { FileChange } from '@libs/core/infrastructure/config/types/general/codeReview.type';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
    }),
}));

describe('GraphContextService', () => {
    let service: GraphContextService;
    let mockAstGraphRepo: jest.Mocked<AstGraphRepository>;
    let mockRepositoryRepo: jest.Mocked<IRepositoryService>;
    let mockSandbox: jest.Mocked<SandboxInstance>;

    const REPO_ID = 'repo-456';

    const graphJson = JSON.stringify({
        nodes: [
            {
                kind: 'function',
                name: 'handleRequest',
                qualified_name: 'src/handler.ts::handleRequest',
                file_path: 'src/handler.ts',
                line_start: 5,
                line_end: 20,
                language: 'typescript',
                is_test: false,
            },
        ],
        edges: [
            {
                kind: 'calls',
                source_qualified: 'src/handler.ts::handleRequest',
                target_qualified: 'src/db.ts::query',
                file_path: 'src/handler.ts',
                line: 10,
            },
        ],
    });

    const promptContent =
        '## Code Graph Context\nFunction handleRequest calls query...';

    function createMockSandbox(
        overrides: Partial<SandboxInstance> = {},
    ): jest.Mocked<SandboxInstance> {
        return {
            remoteCommands: {
                grep: jest.fn(),
                read: jest.fn(),
                listDir: jest.fn(),
            },
            cleanup: jest.fn(),
            type: 'e2b' as const,
            repoDir: '/home/user/repo',
            run: jest
                .fn()
                .mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
            readFile: jest.fn().mockResolvedValue(promptContent),
            writeFile: jest.fn().mockResolvedValue(undefined),
            ...overrides,
        } as jest.Mocked<SandboxInstance>;
    }

    function createChangedFiles(
        filenames: string[],
        opts?: { withPatch?: boolean },
    ): FileChange[] {
        return filenames.map(
            (filename) =>
                ({
                    filename,
                    status: 'modified' as const,
                    sha: 'abc123',
                    content: null,
                    additions: 5,
                    deletions: 2,
                    changes: 7,
                    blob_url: '',
                    raw_url: '',
                    contents_url: '',
                    patch: opts?.withPatch
                        ? `@@ -1,5 +1,7 @@\n+new line`
                        : undefined,
                }) as FileChange,
        );
    }

    beforeEach(async () => {
        mockAstGraphRepo = {
            exportSubgraphJsonString: jest
                .fn()
                .mockResolvedValue('{"nodes":[],"edges":[]}'),
        } as any;

        mockRepositoryRepo = {
            findById: jest.fn().mockResolvedValue({
                uuid: REPO_ID,
                name: 'test-repo',
                astGraphSha: 'sha-main',
            }),
        } as any;

        mockSandbox = createMockSandbox();

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                GraphContextService,
                KodusGraphCli,
                { provide: AstGraphRepository, useValue: mockAstGraphRepo },
                {
                    provide: REPOSITORY_SERVICE_TOKEN,
                    useValue: mockRepositoryRepo,
                },
            ],
        }).compile();

        service = module.get<GraphContextService>(GraphContextService);
    });

    describe('generateContext', () => {
        it('should return empty string when sandbox has no run method', async () => {
            const noRunSandbox = { type: 'null' } as any;

            const result = await service.generateContext(
                noRunSandbox,
                createChangedFiles(['src/handler.ts']),
                REPO_ID,
            );

            expect(result).toBe('');
        });

        it('should return empty string when no file paths extracted', async () => {
            const emptyFiles: FileChange[] = [
                {
                    filename: '',
                    status: 'modified',
                    sha: '',
                    content: null,
                    additions: 0,
                    deletions: 0,
                    changes: 0,
                    blob_url: '',
                    raw_url: '',
                    contents_url: '',
                },
            ] as FileChange[];

            const result = await service.generateContext(
                mockSandbox,
                emptyFiles,
                REPO_ID,
            );

            expect(result).toBe('');
        });

        it('should install, parse files, export subgraph, and produce a prompt', async () => {
            const changedFiles = createChangedFiles(['src/handler.ts'], {
                withPatch: true,
            });

            const result = await service.generateContext(
                mockSandbox,
                changedFiles,
                REPO_ID,
            );

            expect(mockSandbox.run).toHaveBeenCalled();
            expect(mockSandbox.writeFile).toHaveBeenCalled();
            expect(mockSandbox.readFile).toHaveBeenCalled();
            expect(result).toBe(promptContent);
        });

        it('should fall back to generateContextLegacy when repo not found in DB', async () => {
            mockRepositoryRepo.findById.mockResolvedValue(null);
            const changedFiles = createChangedFiles(['src/handler.ts'], {
                withPatch: true,
            });

            const result = await service.generateContext(
                mockSandbox,
                changedFiles,
                REPO_ID,
            );

            expect(result).toBeDefined();
            expect(mockRepositoryRepo.findById).toHaveBeenCalledWith(REPO_ID);
            expect(
                mockAstGraphRepo.exportSubgraphJsonString,
            ).not.toHaveBeenCalled();
        });

        it('should fall back to generateContextLegacy on error', async () => {
            mockAstGraphRepo.exportSubgraphJsonString.mockRejectedValue(
                new Error('DB connection lost'),
            );
            const changedFiles = createChangedFiles(['src/handler.ts'], {
                withPatch: true,
            });

            const result = await service.generateContext(
                mockSandbox,
                changedFiles,
                REPO_ID,
            );

            expect(result).toBeDefined();
        });

        it('should pass baseBranch to the legacy fallback on error', async () => {
            mockAstGraphRepo.exportSubgraphJsonString.mockRejectedValue(
                new Error('DB connection lost'),
            );
            const changedFiles = createChangedFiles(['src/handler.ts'], {
                withPatch: true,
            });

            await service.generateContext(
                mockSandbox,
                changedFiles,
                REPO_ID,
                'main',
            );

            const allRunCalls = mockSandbox.run.mock.calls.map(
                (call) => call[0] as string,
            );
            expect(
                allRunCalls.some(
                    (cmd) =>
                        cmd.includes('git show') && cmd.includes('origin/main'),
                ),
            ).toBe(true);
        });

        it('should pass baseBranch to the legacy fallback when repo not found', async () => {
            mockRepositoryRepo.findById.mockResolvedValue(null);
            const changedFiles = createChangedFiles(['src/handler.ts'], {
                withPatch: true,
            });

            await service.generateContext(
                mockSandbox,
                changedFiles,
                REPO_ID,
                'main',
            );

            const allRunCalls = mockSandbox.run.mock.calls.map(
                (call) => call[0] as string,
            );
            expect(
                allRunCalls.some(
                    (cmd) =>
                        cmd.includes('git show') && cmd.includes('origin/main'),
                ),
            ).toBe(true);
        });

        it('should run the legacy fallback once and reject when repo is not found and it fails', async () => {
            mockRepositoryRepo.findById.mockResolvedValue(null);
            const legacySpy = jest.spyOn(service, 'generateContextLegacy');
            mockSandbox.writeFile.mockRejectedValue(new Error('disk full'));
            const changedFiles = createChangedFiles(['src/handler.ts'], {
                withPatch: true,
            });

            await expect(
                service.generateContext(
                    mockSandbox,
                    changedFiles,
                    REPO_ID,
                    'main',
                ),
            ).rejects.toThrow('disk full');

            expect(legacySpy).toHaveBeenCalledTimes(1);
        });
        it('should fall back to legacy when the context output cannot be read, and reject when the fallback cannot read it either', async () => {
            // #2207: a failed context.xml read used to come back as '', so
            // neither the fallback nor CALLGRAPH_FAILED ever ran.
            const legacySpy = jest.spyOn(service, 'generateContextLegacy');
            mockSandbox.readFile.mockRejectedValue(new Error('read timed out'));
            const changedFiles = createChangedFiles(['src/handler.ts'], {
                withPatch: true,
            });

            await expect(
                service.generateContext(
                    mockSandbox,
                    changedFiles,
                    REPO_ID,
                    'main',
                ),
            ).rejects.toThrow('context.xml could not be read: read timed out');

            expect(legacySpy).toHaveBeenCalledWith(
                mockSandbox,
                changedFiles,
                'main',
            );
        });

        it('should return the legacy context when only the DB-baseline read fails', async () => {
            const legacySpy = jest.spyOn(service, 'generateContextLegacy');
            // graph.json reads are the head parse's, not context.xml's.
            let contextReads = 0;
            mockSandbox.readFile.mockImplementation(async (path: string) => {
                if (path.endsWith('/graph.json')) return '{}';
                if (++contextReads === 1) throw new Error('read timed out');
                return 'legacy context';
            });
            const changedFiles = createChangedFiles(['src/handler.ts'], {
                withPatch: true,
            });

            await expect(
                service.generateContext(
                    mockSandbox,
                    changedFiles,
                    REPO_ID,
                    'main',
                ),
            ).resolves.toBe('legacy context');

            // The second read is the fallback's own, not a retry of the first.
            expect(legacySpy).toHaveBeenCalledWith(
                mockSandbox,
                changedFiles,
                'main',
            );
            expect(contextReads).toBe(2);
        });
    });

    describe('generateContextLegacy', () => {
        it('should return empty string when sandbox has no run method', async () => {
            const noRunSandbox = { type: 'null' } as any;
            const changedFiles = createChangedFiles(['src/handler.ts']);

            const result = await service.generateContextLegacy(
                noRunSandbox,
                changedFiles,
            );

            expect(result).toBe('');
        });

        it('should return empty string when no file paths extracted', async () => {
            const emptyFiles: FileChange[] = [
                {
                    filename: '',
                    status: 'modified',
                    sha: '',
                    content: null,
                    additions: 0,
                    deletions: 0,
                    changes: 0,
                    blob_url: '',
                    raw_url: '',
                    contents_url: '',
                },
            ] as FileChange[];

            const result = await service.generateContextLegacy(
                mockSandbox,
                emptyFiles,
            );

            expect(result).toBe('');
            expect(mockSandbox.run).not.toHaveBeenCalled();
        });

        it('should install kodus-graph, write diff, and generate prompt', async () => {
            const changedFiles = createChangedFiles(
                ['src/handler.ts', 'src/db.ts'],
                { withPatch: true },
            );

            const result = await service.generateContextLegacy(
                mockSandbox,
                changedFiles,
            );

            expect(mockSandbox.run).toHaveBeenCalled();
            expect(mockSandbox.writeFile).toHaveBeenCalled();
            expect(mockSandbox.readFile).toHaveBeenCalled();
            expect(result).toBe(promptContent);
        });

        it('should rethrow on failure so the stage can record CALLGRAPH_FAILED', async () => {
            mockSandbox.run.mockRejectedValue(new Error('sandbox crashed'));
            const changedFiles = createChangedFiles(['src/handler.ts']);

            await expect(
                service.generateContextLegacy(mockSandbox, changedFiles),
            ).rejects.toThrow('sandbox crashed');
        });

        it('should reject when the context output cannot be read, so the stage can record CALLGRAPH_FAILED, but not when it is empty', async () => {
            const changedFiles = createChangedFiles(['src/handler.ts'], {
                withPatch: true,
            });

            mockSandbox.readFile.mockRejectedValue(new Error('read timed out'));
            await expect(
                service.generateContextLegacy(mockSandbox, changedFiles),
            ).rejects.toThrow('context.xml could not be read: read timed out');

            // A file that was read and is empty is an empty context.
            mockSandbox.readFile.mockResolvedValue('');
            await expect(
                service.generateContextLegacy(mockSandbox, changedFiles),
            ).resolves.toBe('');
        });

        it('should pass baseBranch to buildBaseGraphFromGit when provided', async () => {
            const changedFiles = createChangedFiles(['src/handler.ts'], {
                withPatch: true,
            });

            await service.generateContextLegacy(
                mockSandbox,
                changedFiles,
                'main',
            );

            const allRunCalls = mockSandbox.run.mock.calls.map(
                (call) => call[0] as string,
            );
            const hasGitShowCall = allRunCalls.some(
                (cmd) =>
                    cmd.includes('git show') && cmd.includes('origin/main'),
            );
            expect(hasGitShowCall).toBe(true);
        });

        it('parses the changed files so ranking can read graph.json', async () => {
            const changedFiles = createChangedFiles(['src/handler.ts'], {
                withPatch: true,
            });

            await service.generateContextLegacy(mockSandbox, changedFiles);

            const allRunCalls = mockSandbox.run.mock.calls.map(
                (call) => call[0] as string,
            );
            expect(allRunCalls).toContain(
                [
                    'export PATH="$HOME/.bun/bin:$PATH" 2>/dev/null || true',
                    'cd /home/user/repo',
                    `mkdir -p '.kodus-graph'`,
                    `kodus-graph parse --files 'src/handler.ts' --repo-dir '.' --out '.kodus-graph/graph.json'`,
                ].join(' && '),
            );
        });

        it('removes a pre-existing graph.json so a failed parse cannot yield the old graph', async () => {
            let graphExists = true;
            mockSandbox.readFile.mockImplementation(async (path: string) => {
                if (String(path).endsWith('.kodus-graph/graph.json')) {
                    if (!graphExists) throw new Error('File not found');
                    return graphJson;
                }
                return promptContent;
            });
            mockSandbox.run.mockImplementation(async (cmd: any) => {
                const command = Array.isArray(cmd)
                    ? cmd.join(' ')
                    : String(cmd);
                if (
                    command.includes('rm -f') &&
                    command.includes('.kodus-graph/graph.json')
                ) {
                    graphExists = false;
                }
                if (command.includes('kodus-graph parse --files')) {
                    return { stdout: '', stderr: 'parse error', exitCode: 1 };
                }
                return { stdout: '', stderr: '', exitCode: 0 };
            });
            const changedFiles = createChangedFiles(['src/handler.ts'], {
                withPatch: true,
            });

            const prompt = await service.generateContextLegacy(
                mockSandbox,
                changedFiles,
            );

            expect(prompt).toBe(promptContent);
            await expect(
                service.readGraphJson(mockSandbox),
            ).resolves.toBeNull();
        });
    });

    describe('the DB baseline kodus-graph reads', () => {
        // Base: run() in src/a.ts calls helperA (src/b.ts) and other
        // (src/util.ts). The PR adds calls to helperB and clamp, existing
        // functions of those unchanged, already-imported files.
        const dbNode = (
            file: string,
            name: string,
            line: number,
            params: string,
        ) => ({
            kind: 'Function',
            name,
            qualified_name: `${file}::${name}`,
            file_path: file,
            line_start: line,
            line_end: line + 2,
            language: 'TypeScript',
            is_test: false,
            params,
            return_type: 'number',
        });
        const run = dbNode('src/a.ts', 'run', 3, '(x: number)');
        const helperA = dbNode('src/b.ts', 'helperA', 0, '(x: number)');
        const helperB = dbNode('src/b.ts', 'helperB', 4, '(x: number)');
        const clamp = dbNode(
            'src/util.ts',
            'clamp',
            0,
            '(v: number, lo: number, hi: number)',
        );
        const other = dbNode('src/util.ts', 'other', 4, '()');
        const subgraphEdges = [
            {
                kind: 'CALLS',
                source_qualified: run.qualified_name,
                target_qualified: helperA.qualified_name,
                file_path: 'src/a.ts',
                line: 4,
                confidence: 0.9,
            },
            {
                kind: 'CALLS',
                source_qualified: run.qualified_name,
                target_qualified: other.qualified_name,
                file_path: 'src/a.ts',
                line: 5,
                confidence: 0.9,
            },
            {
                kind: 'CONTAINS',
                source_qualified: 'src/a.ts',
                target_qualified: run.qualified_name,
                file_path: 'src/a.ts',
                line: 0,
            },
        ];
        const headGraph = JSON.stringify({
            nodes: [{ ...run, line_end: 7 }],
            edges: [
                {
                    kind: 'IMPORTS',
                    source_qualified: 'src/a.ts',
                    target_qualified: 'src/util.ts',
                    file_path: 'src/a.ts',
                    line: 1,
                },
                {
                    kind: 'IMPORTS',
                    source_qualified: 'src/a.ts',
                    target_qualified: 'src/b.ts',
                    file_path: 'src/a.ts',
                    line: 0,
                },
                {
                    kind: 'IMPORTS',
                    source_qualified: 'src/a.ts',
                    target_qualified: 'src/a.ts',
                    file_path: 'src/a.ts',
                    line: 2,
                },
                {
                    kind: 'CONTAINS',
                    source_qualified: 'src/a.ts',
                    target_qualified: run.qualified_name,
                    file_path: 'src/a.ts',
                    line: 0,
                },
            ],
        });

        function writtenBaseGraph() {
            const call = mockSandbox.writeFile.mock.calls.find(([path]) =>
                String(path).endsWith('/.kodus-graph/base-graph.json'),
            );
            return JSON.parse(String(call?.[1]));
        }

        beforeEach(() => {
            mockSandbox.readFile.mockImplementation(async (path: string) =>
                path.endsWith('/graph.json') ? headGraph : promptContent,
            );
            mockAstGraphRepo.exportSubgraphJsonString.mockResolvedValue(
                JSON.stringify({
                    sha: 'sha-main',
                    nodes: [run, helperA, other],
                    edges: subgraphEdges,
                }),
            );
            mockAstGraphRepo.exportFileNodesJsonString = jest
                .fn()
                .mockResolvedValue(
                    JSON.stringify([helperA, helperB, clamp, other]),
                );
        });

        it('holds the nodes of the files the head parse imports, so a new call into an unchanged file resolves', async () => {
            await service.generateContext(
                mockSandbox,
                createChangedFiles(['src/a.ts'], { withPatch: true }),
                REPO_ID,
            );

            expect(
                mockAstGraphRepo.exportFileNodesJsonString,
            ).toHaveBeenCalledWith(REPO_ID, ['src/b.ts', 'src/util.ts'], 2000);
            const base = writtenBaseGraph();
            const files = Object.fromEntries(
                base.nodes.map((n: any) => [n.name, n.file_path]),
            );
            expect(files).toEqual({
                run: 'src/a.ts',
                helperA: 'src/b.ts',
                other: 'src/util.ts',
                helperB: 'src/b.ts',
                clamp: 'src/util.ts',
            });
            // Nodes only: the edges stay the subgraph's.
            expect(base.edges).toEqual(subgraphEdges);
            expect(base.sha).toBe('sha-main');
        });

        it('caps the imported files it asks for', async () => {
            const many = Array.from({ length: 60 }, (_, i) => ({
                kind: 'IMPORTS',
                source_qualified: 'src/a.ts',
                target_qualified: `src/m${String(i).padStart(2, '0')}.ts`,
                file_path: 'src/a.ts',
                line: i,
            }));
            mockSandbox.readFile.mockImplementation(async (path: string) =>
                path.endsWith('/graph.json')
                    ? JSON.stringify({ nodes: [run], edges: many })
                    : promptContent,
            );

            await service.generateContext(
                mockSandbox,
                createChangedFiles(['src/a.ts'], { withPatch: true }),
                REPO_ID,
            );

            const [, files] = (
                mockAstGraphRepo.exportFileNodesJsonString as jest.Mock
            ).mock.calls[0];
            expect(files).toHaveLength(50);
            expect(files[49]).toBe('src/m49.ts');
        });

        it('writes the subgraph as exported when the head parse imports nothing', async () => {
            mockSandbox.readFile.mockImplementation(async (path: string) =>
                path.endsWith('/graph.json') ? '{}' : promptContent,
            );

            await service.generateContext(
                mockSandbox,
                createChangedFiles(['src/a.ts'], { withPatch: true }),
                REPO_ID,
            );

            expect(
                mockAstGraphRepo.exportFileNodesJsonString,
            ).not.toHaveBeenCalled();
            expect(writtenBaseGraph().nodes).toEqual([run, helperA, other]);
        });
    });

    describe('the diff kodus-graph reads', () => {
        it('is the provider patch as it came, context lines included', async () => {
            // A decorator or JSDoc edit reaches the function below it only
            // through these context lines.
            const patch = [
                '@@ -7,7 +7,7 @@ export class UsersController {',
                '     constructor(private readonly service: UsersService) {}',
                ' ',
                '     @Get()',
                '-    @UseGuards(AuthGuard)',
                '+    @UseGuards(AdminGuard)',
                '     list() {',
                '         return this.service.findAll();',
                '     }',
            ].join('\n');

            await (service as any).writeDiffToSandbox(mockSandbox, [
                { filename: 'src/users.controller.ts', patch },
            ]);

            expect(mockSandbox.writeFile).toHaveBeenCalledWith(
                '/home/user/repo/.kodus-graph/pr.diff',
                `--- a/src/users.controller.ts\n+++ b/src/users.controller.ts\n${patch}\n`,
            );
        });
    });

    describe('readGraphJson', () => {
        it('reads the nodes and edges left in the sandbox without another CLI run', async () => {
            mockSandbox.readFile.mockResolvedValue(graphJson);

            await expect(service.readGraphJson(mockSandbox)).resolves.toEqual(
                expect.objectContaining({
                    nodes: expect.arrayContaining([
                        expect.objectContaining({
                            qualified_name: 'src/handler.ts::handleRequest',
                        }),
                    ]),
                    edges: expect.arrayContaining([
                        expect.objectContaining({ kind: 'calls' }),
                    ]),
                }),
            );
            expect(mockSandbox.run).not.toHaveBeenCalled();
        });

        it('returns null when graph.json is missing or empty', async () => {
            mockSandbox.readFile.mockRejectedValueOnce(
                new Error('File not found'),
            );
            await expect(
                service.readGraphJson(mockSandbox),
            ).resolves.toBeNull();

            mockSandbox.readFile.mockResolvedValueOnce(
                JSON.stringify({ nodes: [], edges: [] }),
            );
            await expect(
                service.readGraphJson(mockSandbox),
            ).resolves.toBeNull();
        });
    });

    describe('parseAndGetGraphJson', () => {
        it('should return null when sandbox has no run method', async () => {
            const noRunSandbox = { type: 'null' } as any;
            const changedFiles = createChangedFiles(['src/handler.ts']);

            const result = await service.parseAndGetGraphJson(
                noRunSandbox,
                changedFiles,
            );

            expect(result).toBeNull();
        });

        it('should return null when no file paths', async () => {
            const emptyFiles: FileChange[] = [
                {
                    filename: '',
                    status: 'modified',
                    sha: '',
                    content: null,
                    additions: 0,
                    deletions: 0,
                    changes: 0,
                    blob_url: '',
                    raw_url: '',
                    contents_url: '',
                },
            ] as FileChange[];

            const result = await service.parseAndGetGraphJson(
                mockSandbox,
                emptyFiles,
            );

            expect(result).toBeNull();
        });

        it('should install, parse files, and read graph JSON via sandbox.readFile()', async () => {
            mockSandbox.readFile.mockResolvedValue(graphJson);
            const changedFiles = createChangedFiles(['src/handler.ts']);

            const result = await service.parseAndGetGraphJson(
                mockSandbox,
                changedFiles,
            );

            expect(mockSandbox.run).toHaveBeenCalled();
            expect(mockSandbox.readFile).toHaveBeenCalledWith(
                '/home/user/repo/.kodus-graph/graph.json',
                { timeoutMs: 10_000 },
            );

            expect(result).toEqual({
                nodes: expect.arrayContaining([
                    expect.objectContaining({ name: 'handleRequest' }),
                ]),
                edges: expect.arrayContaining([
                    expect.objectContaining({ kind: 'calls' }),
                ]),
            });
        });

        it('should return { nodes, edges } on success', async () => {
            mockSandbox.readFile.mockResolvedValue(graphJson);
            const changedFiles = createChangedFiles(['src/handler.ts']);

            const result = await service.parseAndGetGraphJson(
                mockSandbox,
                changedFiles,
            );

            expect(result).not.toBeNull();
            expect(result!.nodes).toHaveLength(1);
            expect(result!.edges).toHaveLength(1);
        });

        it('should return null when graph has 0 nodes', async () => {
            mockSandbox.readFile.mockResolvedValue(
                JSON.stringify({ nodes: [], edges: [] }),
            );
            const changedFiles = createChangedFiles(['src/handler.ts']);

            const result = await service.parseAndGetGraphJson(
                mockSandbox,
                changedFiles,
            );

            expect(result).toBeNull();
        });

        it('should return null on failure', async () => {
            mockSandbox.readFile.mockRejectedValue(new Error('File not found'));
            const changedFiles = createChangedFiles(['src/handler.ts']);

            const result = await service.parseAndGetGraphJson(
                mockSandbox,
                changedFiles,
            );

            expect(result).toBeNull();
        });

        it('should return null on parse command failure', async () => {
            // which-check + install succeed, parse fails
            mockSandbox.run
                .mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0 })
                .mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0 })
                .mockResolvedValueOnce({
                    stdout: '',
                    stderr: 'parse error',
                    exitCode: 1,
                });

            const changedFiles = createChangedFiles(['src/handler.ts']);

            const result = await service.parseAndGetGraphJson(
                mockSandbox,
                changedFiles,
            );

            expect(result).toBeNull();
        });
    });
});
