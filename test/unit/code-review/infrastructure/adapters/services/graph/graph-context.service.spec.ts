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
            exportNamedNodesJsonString: jest.fn().mockResolvedValue('[]'),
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
            // The baseline also reads the head parse (graph.json) for its
            // imports; only the context read fails.
            let contextReads = 0;
            mockSandbox.readFile.mockImplementation(async (path: string) => {
                if (String(path).endsWith('/graph.json')) return '{}';
                contextReads += 1;
                if (contextReads === 1) throw new Error('read timed out');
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

            // The second context read is the fallback's own, not a retry of the first.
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
        // Base: run() in src/a.ts calls helperA (src/b.ts). The PR adds calls
        // to helperB and clamp, existing functions of unchanged files that
        // base never linked to run().
        const dbNode = (file: string, name: string, line: number) => ({
            kind: 'Function',
            name,
            qualified_name: `${file}::${name}`,
            file_path: file,
            line_start: line,
            line_end: line + 2,
            language: 'TypeScript',
            is_test: false,
            params: '(x: number)',
            return_type: 'number',
        });
        const run = dbNode('src/a.ts', 'run', 3);
        const helperA = dbNode('src/b.ts', 'helperA', 0);
        const helperB = dbNode('src/b.ts', 'helperB', 4);
        const clamp = dbNode('src/util/math.ts', 'clamp', 0);
        const subgraphEdges = [
            {
                kind: 'CALLS',
                source_qualified: run.qualified_name,
                target_qualified: helperA.qualified_name,
                file_path: 'src/a.ts',
                line: 4,
                confidence: 0.9,
            },
        ];

        const withPatch = (patch: string) =>
            createChangedFiles(['src/a.ts']).map((f) => ({ ...f, patch }));

        function writtenBaseGraph() {
            const call = mockSandbox.writeFile.mock.calls.find(([path]) =>
                String(path).endsWith('/.kodus-graph/base-graph.json'),
            );
            return JSON.parse(String(call?.[1]));
        }

        beforeEach(() => {
            mockAstGraphRepo.exportSubgraphJsonString.mockResolvedValue(
                JSON.stringify({
                    sha: 'sha-main',
                    nodes: [run, helperA],
                    edges: subgraphEdges,
                }),
            );
            mockAstGraphRepo.exportNamedNodesJsonString.mockResolvedValue(
                JSON.stringify([helperA, helperB, clamp]),
            );
        });

        it('adds the base nodes named by the added lines, from any file, so a new call into an unchanged file resolves', async () => {
            await service.generateContext(
                mockSandbox,
                withPatch(
                    '@@ -3,3 +3,3 @@\n export function run(x: number) {\n-    return helperA(x);\n+    return helperB(clamp(helperA(x)));\n }',
                ),
                REPO_ID,
            );

            expect(
                mockAstGraphRepo.exportNamedNodesJsonString,
            ).toHaveBeenCalledWith(
                REPO_ID,
                ['helperB', 'clamp', 'helperA'],
                ['src/a.ts'],
                2000,
                // run() already calls helperA in src/b.ts on base.
                ['src/b.ts'],
                expect.arrayContaining(['helperB', 'clamp', 'helperA']),
                [],
                // Nothing is called on an object, and no graph.json was read.
                [],
                [],
            );
            const base = writtenBaseGraph();
            expect(base.nodes.map((n: any) => n.qualified_name).sort()).toEqual(
                [
                    'src/a.ts::run',
                    'src/b.ts::helperA',
                    'src/b.ts::helperB',
                    'src/util/math.ts::clamp',
                ].sort(),
            );
            // Nodes only: the edges stay the subgraph's.
            expect(base.edges).toEqual(subgraphEdges);
            expect(base.sha).toBe('sha-main');
        });

        it('keeps every definition of a name, so a call on an untyped receiver stays ambiguous', async () => {
            const queueSave = dbNode('src/queue.js', 'save', 1);
            const orderSave = dbNode('src/order.js', 'save', 1);
            mockAstGraphRepo.exportNamedNodesJsonString.mockResolvedValue(
                JSON.stringify([queueSave, orderSave]),
            );

            await service.generateContext(
                mockSandbox,
                withPatch('@@ -1,1 +1,1 @@\n+    return order.save(x);'),
                REPO_ID,
            );

            const files = writtenBaseGraph()
                .nodes.filter((n: any) => n.name === 'save')
                .map((n: any) => n.file_path);
            expect(files).toEqual(['src/queue.js', 'src/order.js']);
        });

        it('reads names only from added lines, without keywords or one-letter names', async () => {
            await service.generateContext(
                mockSandbox,
                withPatch(
                    '@@ -1,3 +1,3 @@\n const kept = unchanged(y);\n-gone(x);\n+if (x) return save(order);',
                ),
                REPO_ID,
            );

            const [, names] = (
                mockAstGraphRepo.exportNamedNodesJsonString as jest.Mock
            ).mock.calls[0];
            expect(names).toEqual(['save', 'order']);
        });

        it('reads the added lines of a line-numbered patch too', async () => {
            const files = createChangedFiles(['src/a.ts']).map((f) => ({
                ...f,
                patchWithLinesStr:
                    "## file: 'src/a.ts'\n@@ -3,1 +3,1 @@\n4 +    return helperB(x);",
            }));

            await service.generateContext(mockSandbox, files, REPO_ID);

            const [, names] = (
                mockAstGraphRepo.exportNamedNodesJsonString as jest.Mock
            ).mock.calls[0];
            expect(names).toEqual(['helperB']);
        });

        it('asks for at most 500 names, the first ones the added lines use', async () => {
            const lines = Array.from(
                { length: 600 },
                (_, i) => `+    call${i}(x);`,
            ).join('\n');

            await service.generateContext(
                mockSandbox,
                withPatch(`@@ -1,1 +1,600 @@\n${lines}`),
                REPO_ID,
            );

            const [, names] = (
                mockAstGraphRepo.exportNamedNodesJsonString as jest.Mock
            ).mock.calls[0];
            expect(names).toHaveLength(500);
            expect(names[0]).toBe('call0');
            expect(names[499]).toBe('call499');
        });

        const namesAsked = () =>
            (mockAstGraphRepo.exportNamedNodesJsonString as jest.Mock).mock
                .calls[0][1];

        it('leaves comments and string literals out of the names, but not interpolated code', async () => {
            await service.generateContext(
                mockSandbox,
                withPatch(
                    [
                        '@@ -1,1 +1,5 @@',
                        '+    // explain why helperA is skipped here',
                        '+    /* and this block too */',
                        '+     * a doc line naming clamp',
                        "+    log('calling helperB with ' + `${tmpl}`);",
                        '+    return save(order); // trailing remark',
                    ].join('\n'),
                ),
                REPO_ID,
            );

            expect(namesAsked()).toEqual(['log', 'save', 'tmpl', 'order']);
        });

        const patchOf = (path: string, ...added: string[]) => [
            {
                ...createChangedFiles([path])[0],
                patch: [
                    `@@ -1,1 +1,${added.length} @@`,
                    ...added.map((line) => `+${line}`),
                ].join('\n'),
            },
        ];

        it('keeps the calls inside a template literal interpolation', async () => {
            await service.generateContext(
                mockSandbox,
                patchOf(
                    'src/report.ts',
                    '    return `Generated at ${formatDate(at)} by ${user.name("x y")}`;',
                ),
                REPO_ID,
            );

            expect(namesAsked()).toEqual(['formatDate', 'name', 'at', 'user']);
        });

        it('keeps the calls inside a Python f-string, not inside a plain string or an escaped brace', async () => {
            await service.generateContext(
                mockSandbox,
                patchOf(
                    'src/report.py',
                    '    title = f"Generated at {fmt_date(at)} {{literal_brace}}"',
                    '    note = "{not_interpolated(x)}"',
                    "    path = rf'{base_dir()}/out'",
                ),
                REPO_ID,
            );

            expect(namesAsked()).toEqual([
                'fmt_date',
                'base_dir',
                'title',
                'at',
                'note',
                'path',
            ]);
        });

        it.each(['lib/report.rb', 'lib/report.ex'])(
            'keeps the calls inside a #{} interpolation of %s, not inside a single-quoted string',
            async (path) => {
                await service.generateContext(
                    mockSandbox,
                    patchOf(
                        path,
                        '    "Generated at #{Fmt.format_date(at)}"',
                        "    note = '#{not_interpolated(x)}'",
                    ),
                    REPO_ID,
                );

                expect(namesAsked()).toEqual([
                    'format_date',
                    'Fmt',
                    'at',
                    'note',
                ]);
            },
        );

        it('keeps the calls inside a Swift \\() interpolation, not after an escaped backslash', async () => {
            await service.generateContext(
                mockSandbox,
                patchOf(
                    'Sources/Report.swift',
                    '    return "at \\(formatDate(at))"',
                    '    let pattern = "\\\\(not_interpolated)"',
                ),
                REPO_ID,
            );

            expect(namesAsked()).toEqual(['formatDate', 'at', 'pattern']);
        });

        it.each([
            [
                'src/Paths.cs',
                '    var path = $@"{root}\\{fileName}";',
                ['path', 'root', 'fileName'],
            ],
            [
                'src/paths.py',
                '    target = rf"{base}\\{name}"',
                ['target', 'base', 'name'],
            ],
        ])(
            'keeps an interpolation after a backslash in a raw literal (%s), where the backslash escapes nothing',
            async (path, line, names) => {
                await service.generateContext(
                    mockSandbox,
                    patchOf(path, line),
                    REPO_ID,
                );

                expect(namesAsked()).toEqual(names);
            },
        );

        it('opens no \\() or #{} body in the other languages', async () => {
            await service.generateContext(
                mockSandbox,
                patchOf(
                    'src/report.py',
                    '    group = r"\\(group_name\\)"',
                    '    note = "#{not_interpolated(x)}"',
                ),
                REPO_ID,
            );

            expect(namesAsked()).toEqual(['group', 'note']);
        });

        it('cuts a # comment only outside the literals, not at a # in an f-string format spec', async () => {
            await service.generateContext(
                mockSandbox,
                patchOf(
                    'src/report.py',
                    '    log(f"{val:#x}", fetch_data(y))',
                    '    shown = f"{a}" # not_called(b)',
                    '    tag = "#" + make_tag(y)  # not_called(c)',
                ),
                REPO_ID,
            );

            expect(namesAsked()).toEqual([
                'log',
                'fetch_data',
                'make_tag',
                'val',
                'shown',
                'tag',
            ]);
        });

        it('reads a Go dereference assignment as code, a doc-comment line still as a comment', async () => {
            await service.generateContext(
                mockSandbox,
                patchOf(
                    'main.go',
                    '/**',
                    ' * a doc line naming docOnly()',
                    ' *',
                    ' */',
                    '\t*cfg = conf.Load(path)',
                ),
                REPO_ID,
            );

            expect(namesAsked()).toEqual(['Load', 'cfg', 'conf', 'path']);
        });

        it('reads Python star-arg lines and floor division as code, # as the only comment', async () => {
            await service.generateContext(
                mockSandbox,
                patchOf(
                    'src/pages.py',
                    '        **build_options(cfg),',
                    '    pages = total // per_page(cfg)  # not_called(x)',
                    '    # commented_out(cfg)',
                ),
                REPO_ID,
            );

            expect(namesAsked()).toEqual([
                'build_options',
                'per_page',
                'cfg',
                'pages',
                'total',
            ]);
        });

        it('puts called names of non-test files first, spec files last, so a later call still fits under the cap', async () => {
            // Shaped like a PR whose spec files come first and use up the cap.
            const spec = {
                ...createChangedFiles(['src/a.spec.ts'])[0],
                patch: `@@ -1,1 +1,600 @@\n${Array.from(
                    { length: 600 },
                    (_, i) => `+    expect(specName${i}).toBe(1);`,
                ).join('\n')}`,
            };
            const prod = {
                ...createChangedFiles(['src/z.ts'])[0],
                patch: '@@ -1,1 +1,1 @@\n+    const out = new PipelineExecutor().execute(input);',
            };

            await service.generateContext(mockSandbox, [spec, prod], REPO_ID);

            const names = namesAsked();
            expect(names.slice(0, 4)).toEqual([
                'PipelineExecutor',
                'execute',
                'out',
                'input',
            ]);
            expect(names).toHaveLength(500);
        });

        it('leaves out the old path of a renamed file, so its deleted definitions do not come back', async () => {
            const renamed = {
                ...createChangedFiles(['src/lib/util.js'])[0],
                previous_filename: 'src/util.js',
                patch: '@@ -1,1 +1,1 @@\n+    return u.clamp(x, 0, 10);',
            };

            await service.generateContext(mockSandbox, [renamed], REPO_ID);

            const [, , excludeFiles] = (
                mockAstGraphRepo.exportNamedNodesJsonString as jest.Mock
            ).mock.calls[0];
            expect(excludeFiles).toEqual(['src/lib/util.js', 'src/util.js']);
        });

        it('ranks first the definitions in files the head parse imports, so a DI call keeps its target under the cut', async () => {
            mockSandbox.readFile.mockImplementation(async (path: string) =>
                String(path).endsWith('/graph.json')
                    ? JSON.stringify({
                          nodes: [run],
                          edges: [
                              {
                                  kind: 'IMPORTS',
                                  source_qualified: 'src/a.ts',
                                  target_qualified:
                                      'src/use-cases/foo.use-case.ts',
                              },
                              {
                                  kind: 'IMPORTS',
                                  source_qualified: 'src/a.ts',
                                  target_qualified: 'src/a.ts',
                              },
                              {
                                  kind: 'CALLS',
                                  source_qualified: 'src/a.ts::run',
                                  target_qualified: 'src/x.ts',
                              },
                          ],
                      })
                    : '<context/>',
            );

            await service.generateContext(
                mockSandbox,
                withPatch(
                    '@@ -1,1 +1,1 @@\n+    return this.fooUseCase.execute(input);',
                ),
                REPO_ID,
            );

            const [, , , , preferFiles, preferTypes] = (
                mockAstGraphRepo.exportNamedNodesJsonString as jest.Mock
            ).mock.calls[0];
            expect(preferFiles).toEqual([
                'src/use-cases/foo.use-case.ts',
                'src/b.ts',
            ]);
            // run is (x: number): number.
            expect(preferTypes).toContain('number');
        });

        it('ranks first the methods of the types the changed code takes, so a class imported through a barrel keeps its target', async () => {
            const constructorNode = {
                ...dbNode('src/a.ts', 'constructor', 1),
                kind: 'Constructor',
                parent_name: 'Handler',
                params: '(private readonly fooUseCase: FooUseCase, logger: Logger)',
                return_type: undefined,
            };
            const handleNode = {
                ...dbNode('src/a.ts', 'handle', 5),
                params: '(input: FooInput)',
                return_type: 'Promise<FooOutput>',
            };
            mockSandbox.readFile.mockImplementation(async (path: string) =>
                String(path).endsWith('/graph.json')
                    ? JSON.stringify({
                          nodes: [constructorNode, handleNode],
                          edges: [
                              {
                                  kind: 'IMPORTS',
                                  source_qualified: 'src/a.ts',
                                  target_qualified: 'src/use-cases/index.ts',
                              },
                          ],
                      })
                    : '<context/>',
            );

            await service.generateContext(
                mockSandbox,
                withPatch(
                    '@@ -1,1 +1,1 @@\n+    return this.fooUseCase.execute(input);',
                ),
                REPO_ID,
            );

            const [, names, , , preferFiles, preferTypes] = (
                mockAstGraphRepo.exportNamedNodesJsonString as jest.Mock
            ).mock.calls[0];
            expect(names).toEqual(['execute', 'fooUseCase', 'input']);
            // The barrel defines no execute: only the type reaches foo.use-case.ts.
            expect(preferFiles).toEqual(['src/use-cases/index.ts', 'src/b.ts']);
            expect(preferTypes).toEqual(
                expect.arrayContaining([
                    'readonly',
                    'fooUseCase',
                    'FooUseCase',
                    'logger',
                    'Logger',
                    'input',
                    'FooInput',
                    'Promise',
                    'FooOutput',
                ]),
            );
        });

        it.each(['lib/report.rb', 'lib/report.ex'])(
            'keeps the calls inside a #{} interpolation of a heredoc line of %s, and still cuts the comments',
            async (path) => {
                // The lines of a heredoc carry no quote, so nothing tells
                // that the `#{` is inside a literal.
                await service.generateContext(
                    mockSandbox,
                    patchOf(
                        path,
                        '    Total: #{Fmt.format_money(total)}',
                        '    #{render_footer(at)}',
                        "    Don't pay #{late_fee(at)} if it isn't due",
                        '    Order ##{order_number(at)} shipped',
                        '    x = 1 # hidden(b)',
                        '    # hidden(z)',
                        '    ## hidden(z)',
                    ),
                    REPO_ID,
                );

                const names = namesAsked();
                expect(names.slice(0, 4)).toEqual([
                    'format_money',
                    'render_footer',
                    'late_fee',
                    'order_number',
                ]);
                expect(names).not.toContain('hidden');
            },
        );

        it("ranks next the definitions in the directory of an imported barrel, so a class instantiated at the file's top level keeps its methods", async () => {
            // `const uc = new Foo()` at module level leaves no CALLS edge,
            // in base or head: only the barrel import points at the class.
            const importOf = (target: string) => ({
                kind: 'IMPORTS',
                source_qualified: 'src/a.ts',
                target_qualified: target,
            });
            mockSandbox.readFile.mockImplementation(async (path: string) =>
                String(path).endsWith('/graph.json')
                    ? JSON.stringify({
                          nodes: [dbNode('src/a.ts', 'handle', 3)],
                          edges: [
                              importOf('src/use-cases/index.ts'),
                              importOf('app/services/__init__.py'),
                              importOf('src/b.ts'),
                              importOf('index.ts'),
                          ],
                      })
                    : '<context/>',
            );

            await service.generateContext(
                mockSandbox,
                withPatch('@@ -3,1 +3,1 @@\n+    return uc.run(n);'),
                REPO_ID,
            );

            const [, , , , , , preferDirs] = (
                mockAstGraphRepo.exportNamedNodesJsonString as jest.Mock
            ).mock.calls[0];
            // A barrel at the repo's root says nothing: every file is under it.
            expect(preferDirs).toEqual(['src/use-cases/', 'app/services/']);
        });

        it('ranks first the definitions in files the changed code already calls on base, so a class from a barrel and instantiated in the file keeps its methods', async () => {
            // Base: handle() in src/a.ts does `new Foo()`, which kodus-graph
            // resolved through src/lib/index.ts to src/lib/foo.ts. The PR adds
            // foo.run(n); other classes define run too.
            const handle = dbNode('src/a.ts', 'handle', 3);
            const fooClass = {
                ...dbNode('src/lib/foo.ts', 'Foo', 0),
                kind: 'Class',
                params: undefined,
                return_type: undefined,
            };
            const caller = dbNode('src/c.ts', 'caller', 0);
            mockAstGraphRepo.exportSubgraphJsonString.mockResolvedValue(
                JSON.stringify({
                    sha: 'sha-main',
                    nodes: [handle, fooClass, caller],
                    edges: [
                        {
                            kind: 'CALLS',
                            source_qualified: handle.qualified_name,
                            target_qualified: fooClass.qualified_name,
                            file_path: 'src/a.ts',
                        },
                        // A caller of the changed code is not a file it calls.
                        {
                            kind: 'CALLS',
                            source_qualified: caller.qualified_name,
                            target_qualified: handle.qualified_name,
                            file_path: 'src/c.ts',
                        },
                    ],
                }),
            );
            mockSandbox.readFile.mockImplementation(async (path: string) =>
                String(path).endsWith('/graph.json')
                    ? JSON.stringify({
                          nodes: [{ ...handle, params: '(n: number)' }],
                          edges: [
                              {
                                  kind: 'IMPORTS',
                                  source_qualified: 'src/a.ts',
                                  target_qualified: 'src/lib/index.ts',
                              },
                          ],
                      })
                    : '<context/>',
            );

            await service.generateContext(
                mockSandbox,
                withPatch('@@ -3,1 +3,1 @@\n+    return foo.run(n);'),
                REPO_ID,
            );

            const [, names, , , preferFiles] = (
                mockAstGraphRepo.exportNamedNodesJsonString as jest.Mock
            ).mock.calls[0];
            expect(names).toEqual(['run', 'foo']);
            expect(preferFiles).toEqual(['src/lib/index.ts', 'src/lib/foo.ts']);
        });

        it('ranks first the methods of the classes the changed files name, wherever they name them', async () => {
            // The instance is created at module level, outside the patch: it
            // leaves no CALLS edge, and the barrel's directory holds as many
            // `save` as classes. Only the file's own text names the class.
            const views = {
                ...patchOf('app/views.py', '    return svc.save(order)')[0],
                fileContent: [
                    'from app.services import OrderService',
                    '',
                    'svc = OrderService()',
                    '',
                    'def handle(order):',
                    '    return svc.save(order)',
                ].join('\n'),
            };
            await service.generateContext(
                mockSandbox,
                [
                    views,
                    // No content fetched: its patch, context lines included.
                    ...withPatch(
                        '@@ -1,2 +1,2 @@\n const uc = new FooUseCase();\n+uc.execute(input);',
                    ),
                ],
                REPO_ID,
            );

            const [, , , , , preferTypes] = (
                mockAstGraphRepo.exportNamedNodesJsonString as jest.Mock
            ).mock.calls[0];
            expect(preferTypes).toEqual(
                expect.arrayContaining(['OrderService', 'FooUseCase']),
            );
        });

        it('sends every class the changed files name, however many other names a large PR has', async () => {
            mockSandbox.readFile.mockImplementation(async (path: string) =>
                String(path).endsWith('/graph.json')
                    ? JSON.stringify({
                          nodes: Array.from({ length: 1500 }, (_, n) => ({
                              ...dbNode('src/a.ts', `fn${n}`, n),
                              params: `(a${n}: x, b${n}: x, c${n}: x, d${n}: x)`,
                          })),
                          edges: [],
                      })
                    : '<context/>',
            );
            await service.generateContext(
                mockSandbox,
                [
                    {
                        ...withPatch('@@ -1,1 +1,1 @@\n+svc.save(order);')[0],
                        fileContent: [
                            ...Array.from({ length: 6000 }, (_, n) => `v${n}`),
                            'svc = OrderService()',
                        ].join(' '),
                    },
                ],
                REPO_ID,
            );

            const [, , , , , preferTypes] = (
                mockAstGraphRepo.exportNamedNodesJsonString as jest.Mock
            ).mock.calls[0];
            expect(preferTypes).toEqual(
                expect.arrayContaining(['d1499', 'v5999', 'OrderService']),
            );
        });

        describe('the classes the added lines call into', () => {
            const receiverTypes = async (...files: FileChange[]) => {
                await service.generateContext(mockSandbox, files, REPO_ID);
                return (
                    mockAstGraphRepo.exportNamedNodesJsonString as jest.Mock
                ).mock.calls[0][7] as string[];
            };
            const changedFile = (
                path: string,
                fileContent: string,
                ...added: string[]
            ) => ({ ...patchOf(path, ...added)[0], fileContent });

            it.each([
                [
                    'a constructor with one parameter per line',
                    'constructor(\n  private readonly createOrder: CreateOrder,\n  private readonly updateOrder: UpdateOrder,\n) {}',
                ],
                [
                    'a constructor on one line',
                    'constructor(private createOrder: CreateOrder, private updateOrder: UpdateOrder) {}',
                ],
            ])('are read from %s, the siblings left out', async (_, text) => {
                const types = await receiverTypes(
                    changedFile(
                        'src/a.ts',
                        text,
                        '    await this.updateOrder.execute(input);',
                    ),
                );
                expect(types).toContain('UpdateOrder');
                expect(types).not.toContain('CreateOrder');
            });

            it('are read across a line break before the dot, from new Foo() and from other languages', async () => {
                const types = await receiverTypes(
                    changedFile(
                        'src/a.ts',
                        'private readonly updateOrder: UpdateOrder,\nnew FooUseCase().run(input);',
                        '    await this.updateOrder',
                        '        .execute(input);',
                        '    new FooUseCase().run(input);',
                    ),
                    changedFile(
                        'app/views.py',
                        'svc = OrderService()\nother = OtherService()',
                        '    return svc.save(order)',
                    ),
                    changedFile(
                        'src/A.java',
                        'private Mailer mailer;\nprivate Queue queue;',
                        '        mailer.send(order);',
                    ),
                );
                expect(types).toEqual(
                    expect.arrayContaining([
                        'UpdateOrder',
                        'FooUseCase',
                        'OrderService',
                        'Mailer',
                    ]),
                );
                expect(types).not.toContain('OtherService');
                expect(types).not.toContain('Queue');
            });

            it.each([
                [
                    'a promoted constructor parameter',
                    'public function __construct(\n    private CreateOrder $createOrder,\n    private UpdateOrder $updateOrder,\n) {}',
                ],
                [
                    'a typed property',
                    'private CreateOrder $createOrder;\nprivate UpdateOrder $updateOrder;',
                ],
            ])('are read in PHP from %s, without its $', async (_, text) => {
                const types = await receiverTypes(
                    changedFile(
                        'app/OrdersController.php',
                        `${text}\n$this->logger->info($message);\n$this->updateOrder->execute($input);`,
                        '        $this->updateOrder->execute($input);',
                    ),
                );
                expect(types).toContain('UpdateOrder');
                expect(types).not.toContain('CreateOrder');
                // `$this` is not a receiver: its other lines stay out.
                expect(types).not.toContain('logger');
            });

            it('keep the $ of a JavaScript name, which is part of it', async () => {
                const types = await receiverTypes(
                    changedFile(
                        'src/a.ts',
                        'const $orders: OrderStore = a;\nconst orders: OrderList = b;',
                        '    $orders.save(input);',
                    ),
                );
                expect(types).toContain('OrderStore');
                expect(types).not.toContain('OrderList');
            });

            it('are read from the file that makes the call, not from another one that uses the same name', async () => {
                const types = await receiverTypes(
                    changedFile(
                        'src/a.ts',
                        'private readonly service: OrderService,',
                        '    this.service.save(order);',
                    ),
                    changedFile(
                        'src/users.ts',
                        'private readonly service: UserService,',
                        "    log('x');",
                    ),
                );
                expect(types).toContain('OrderService');
                expect(types).not.toContain('UserService');
            });
        });

        it('sends the types the changed functions take or return apart from the other names', async () => {
            mockSandbox.readFile.mockImplementation(async (path: string) =>
                String(path).endsWith('/graph.json')
                    ? JSON.stringify({ nodes: [run], edges: [] })
                    : '<context/>',
            );
            await service.generateContext(
                mockSandbox,
                withPatch('@@ -1,1 +1,1 @@\n+uc.execute(input);'),
                REPO_ID,
            );
            // run is (x: number): number.
            expect(
                (mockAstGraphRepo.exportNamedNodesJsonString as jest.Mock).mock
                    .calls[0][8],
            ).toEqual(['number']);
        });

        it('writes the subgraph as exported when the added lines name nothing', async () => {
            await service.generateContext(
                mockSandbox,
                withPatch('@@ -1,1 +1,1 @@\n-    x();\n+    }'),
                REPO_ID,
            );

            expect(
                mockAstGraphRepo.exportNamedNodesJsonString,
            ).not.toHaveBeenCalled();
            expect(writtenBaseGraph().nodes).toEqual([run, helperA]);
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
