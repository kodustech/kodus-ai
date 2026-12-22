/**
 * INTEGRATION TEST — AstGraphRepository.exportNamedNodesJsonString against a
 * real Postgres: the base nodes the code review's graph baseline adds for the
 * names a PR's added lines use. Pins that the node budget is shared
 * round-robin per name (a name defined in thousands of places, like a
 * generated client, cannot crowd out another name), that test nodes and the
 * changed files are left out, and that the query reads idx_ast_nodes_repo_name.
 *
 * It creates its own schema with the ast_nodes table and the indexes of
 * migrations 1775690886942-AstGraphTables and
 * 2026122100000000-AstNodesRepoNameIndex. Locally, an unreachable Postgres
 * skips the suite with a warning; in CI it fails.
 */
require('dotenv').config();

import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { KodusDataSource } from '@libs/core/infrastructure/database/typeorm/kodus-data-source';

import { AstGraphRepository } from './astGraph.repository';

const schema = `it_astnamed_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

const connection = {
    host: process.env.TEST_PG_HOST ?? 'localhost',
    port: parseInt(
        process.env.TEST_PG_PORT ?? process.env.API_PG_DB_PORT ?? '5432',
        10,
    ),
    username:
        process.env.TEST_PG_USER ??
        process.env.API_PG_DB_USERNAME ??
        'kodusdev',
    password:
        process.env.TEST_PG_PASSWORD ??
        process.env.API_PG_DB_PASSWORD ??
        'kodusdev',
    database:
        process.env.TEST_PG_DB ?? process.env.API_PG_DB_DATABASE ?? 'kodus_db',
};

const dataSource = new KodusDataSource({
    type: 'postgres',
    ...connection,
    logging: false,
    synchronize: false,
    entities: [],
    // Every query of this suite, the repository's included, resolves the
    // unqualified ast_* tables in the suite's own schema.
    extra: { options: `-c search_path=${schema}` },
});

const UNREACHABLE = new Set([
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ETIMEDOUT',
]);

const skipIntegration = process.env.SKIP_INTEGRATION === 'true';
// CI fails on an unreachable Postgres instead of skipping. Any CI marker
// counts (CI=true, CI=1, ...) except an explicit false or 0.
const ciMarker = (process.env.CI ?? '').trim().toLowerCase();
const runningInCi = ciMarker !== '' && ciMarker !== 'false' && ciMarker !== '0';

type Node = { name: string; qualified_name: string; file_path: string };

(skipIntegration ? describe.skip : describe)(
    'AstGraphRepository.exportNamedNodesJsonString (integration, real Postgres)',
    () => {
        let canRun = true;
        const executed: string[] = [];
        let repository: AstGraphRepository;

        const repoId = randomUUID();
        const otherRepoId = randomUUID();

        const named = async (
            names: string[],
            excludeFiles: string[],
            limit: number,
            preferFiles: string[] = [],
            preferTypes: string[] = [],
            preferDirs: string[] = [],
            receiverTypes: string[] = [],
            signatureTypes: string[] = [],
        ): Promise<Node[]> =>
            JSON.parse(
                await repository.exportNamedNodesJsonString(
                    repoId,
                    names,
                    excludeFiles,
                    limit,
                    preferFiles,
                    preferTypes,
                    preferDirs,
                    receiverTypes,
                    signatureTypes,
                ),
            );

        // Eight use cases that define `perform`; Update sorts last by path.
        const USE_CASES = [
            'Cancel',
            'Create',
            'Delete',
            'Find',
            'List',
            'Refund',
            'Ship',
            'Update',
        ];
        const useCaseFile = (useCase: string) =>
            `src/orders/${useCase.toLowerCase()}-order.use-case.ts`;
        const useCaseType = (useCase: string) => `${useCase}OrderUseCase`;

        beforeAll(async () => {
            try {
                await dataSource.initialize();
            } catch (error) {
                const code = (error as { code?: string })?.code ?? '';
                if (UNREACHABLE.has(code) && !runningInCi) {
                    canRun = false;
                    console.warn(
                        `[integration] Postgres unreachable (${code}): the named-nodes query was NOT exercised.`,
                    );
                    return;
                }
                throw error;
            }

            const recording = {
                query: (sql: string, params?: unknown[]) => {
                    executed.push(sql);
                    return dataSource.query(sql, params);
                },
            };
            repository = new AstGraphRepository(
                {} as any,
                {} as any,
                recording as unknown as DataSource,
            );

            await dataSource.query(`CREATE SCHEMA ${schema}`);
            await dataSource.query(`
                CREATE TABLE ast_nodes (
                    id BIGSERIAL PRIMARY KEY,
                    repo_id uuid NOT NULL,
                    kind text NOT NULL,
                    name text NOT NULL,
                    qualified_name text NOT NULL,
                    file_path text NOT NULL,
                    line_start integer, line_end integer, language text,
                    parent_name text, params text, return_type text,
                    modifiers text, is_test boolean NOT NULL DEFAULT false,
                    file_hash text,
                    CONSTRAINT uq_it_nodes UNIQUE (repo_id, qualified_name)
                );
                CREATE INDEX idx_ast_nodes_repo_qual ON ast_nodes (repo_id, qualified_name);
                CREATE INDEX idx_ast_nodes_repo_kind ON ast_nodes (repo_id, kind);
                CREATE INDEX idx_ast_nodes_repo_file ON ast_nodes (repo_id, file_path);
                CREATE INDEX idx_ast_nodes_repo_name ON ast_nodes (repo_id, name);
            `);

            const insert = (
                repo: string,
                kind: string,
                name: string,
                file: string,
                line: number,
                isTest = false,
                parentName: string | null = null,
            ) =>
                dataSource.query(
                    `INSERT INTO ast_nodes (repo_id, kind, name, qualified_name, file_path, line_start, line_end, language, is_test, parent_name)
                     VALUES ($1, $2, $3, $4, $5, $6, $6 + 2, 'typescript', $7, $8)`,
                    [
                        repo,
                        kind,
                        name,
                        `${file}::${name}@${line}`,
                        file,
                        line,
                        isTest,
                        parentName,
                    ],
                );

            for (const repo of [repoId, otherRepoId]) {
                await insert(repo, 'Function', 'clamp', 'src/utils/math.ts', 1);
                await insert(repo, 'Method', 'save', 'src/order.ts', 3);
                await insert(repo, 'Method', 'save', 'src/queue.ts', 5);
                await insert(repo, 'Method', 'save', 'src/a.ts', 9); // a changed file
                await insert(
                    repo,
                    'Test',
                    'save',
                    'test/save.spec.ts',
                    1,
                    true,
                );
                await insert(
                    repo,
                    'Function',
                    'save',
                    'test/helpers.ts',
                    1,
                    true,
                );
            }
            // `execute` of five use cases that sort before the one a DI call
            // in the PR resolves to (src/use-cases/foo.use-case.ts): four
            // with no parent (a NULL must not rank first), one of another class.
            for (let i = 0; i < 5; i++) {
                await insert(
                    repoId,
                    'Method',
                    'execute',
                    `src/a-other/u${i}.use-case.ts`,
                    1,
                    false,
                    i === 0 ? 'OtherUseCase' : null,
                );
            }
            await insert(
                repoId,
                'Method',
                'execute',
                'src/use-cases/foo.use-case.ts',
                1,
                false,
                'FooUseCase',
            );
            for (const useCase of USE_CASES)
                await insert(
                    repoId,
                    'Method',
                    'perform',
                    useCaseFile(useCase),
                    1,
                    false,
                    useCaseType(useCase),
                );
            // A generated client that defines `request` 2500 times, sorting
            // before src/utils: with ORDER BY file_path it took the budget.
            await dataSource.query(
                `INSERT INTO ast_nodes (repo_id, kind, name, qualified_name, file_path, line_start, line_end, language, parent_name)
                 SELECT $1, 'Method', 'request', 'src/api/generated.ts::request@' || i, 'src/api/generated.ts', i, i, 'typescript', 'ApiClient'
                 FROM generate_series(1, 2500) i`,
                [repoId],
            );
            // A repo large enough for the planner to prefer an index.
            await dataSource.query(
                `INSERT INTO ast_nodes (repo_id, kind, name, qualified_name, file_path, line_start, line_end, language)
                 SELECT $1, 'Function', 'fn' || i, 'gen/f' || i || '.ts::fn' || i, 'gen/f' || i || '.ts', 1, 2, 'typescript'
                 FROM generate_series(1, 50000) i`,
                [repoId],
            );
            await dataSource.query(`ANALYZE ast_nodes;`);
        });

        afterAll(async () => {
            if (dataSource.isInitialized) {
                await dataSource.query(
                    `DROP SCHEMA IF EXISTS ${schema} CASCADE`,
                );
                await dataSource.destroy();
            }
        });

        it('keeps every definition of a name, without test nodes, changed files or other repos', async () => {
            if (!canRun) return;
            const nodes = await named(['save'], ['src/a.ts'], 2000);
            expect(nodes.map((n) => n.file_path).sort()).toEqual([
                'src/order.ts',
                'src/queue.ts',
            ]);
        });

        it('shares the budget round-robin per name, so a name defined everywhere does not crowd out the others', async () => {
            if (!canRun) return;
            const nodes = await named(
                ['request', 'clamp', 'save'],
                ['src/a.ts'],
                2000,
            );
            expect(nodes).toHaveLength(2000);
            expect(nodes.filter((n) => n.name === 'clamp')).toHaveLength(1);
            expect(nodes.filter((n) => n.name === 'save')).toHaveLength(2);
            expect(nodes.filter((n) => n.name === 'request')).toHaveLength(
                1997,
            );
        });

        it("keeps a name's definitions in the preferred (imported) files when the budget cuts it", async () => {
            if (!canRun) return;
            const cut = await named(['execute'], [], 2);
            expect(cut.map((n) => n.file_path)).not.toContain(
                'src/use-cases/foo.use-case.ts',
            );
            const preferred = await named(['execute'], [], 2, [
                'src/use-cases/foo.use-case.ts',
            ]);
            expect(preferred.map((n) => n.file_path)).toContain(
                'src/use-cases/foo.use-case.ts',
            );
            expect(preferred).toHaveLength(2);
        });

        it("keeps a name's definitions in a preferred type (a class imported through a barrel) when the budget cuts it", async () => {
            if (!canRun) return;
            // The barrel index.ts the changed code imports defines no execute.
            const barrel = await named(
                ['execute'],
                [],
                2,
                ['src/use-cases/index.ts'],
                ['FooUseCase', 'fooUseCase', 'input'],
            );
            expect(barrel.map((n) => n.file_path)).toEqual([
                'src/use-cases/foo.use-case.ts',
                'src/a-other/u0.use-case.ts',
            ]);
        });

        it("keeps a name's definitions under an imported barrel's directory when the budget cuts it, after the exact files and types", async () => {
            if (!canRun) return;
            const barrel = await named(
                ['execute'],
                [],
                1,
                ['src/use-cases/index.ts'],
                [],
                ['src/use-cases/'],
            );
            expect(barrel.map((n) => n.file_path)).toEqual([
                'src/use-cases/foo.use-case.ts',
            ]);
            // A wide barrel (src/index.ts) does not outrank the exact file.
            const wide = await named(
                ['execute'],
                [],
                1,
                ['src/use-cases/foo.use-case.ts'],
                [],
                ['src/'],
            );
            expect(wide.map((n) => n.file_path)).toEqual([
                'src/use-cases/foo.use-case.ts',
            ]);
        });

        it('keeps the method of a class the changed file names over its siblings in the same barrel directory', async () => {
            if (!canRun) return;
            // u0..u4 and foo all define execute behind one barrel (src/).
            const named_ = await named(
                ['execute'],
                [],
                1,
                ['src/index.ts'],
                ['FooUseCase'],
                ['src/'],
            );
            expect(named_.map((n) => n.file_path)).toEqual([
                'src/use-cases/foo.use-case.ts',
            ]);
        });

        it('keeps the definition in the imported file when the changed files name more classes than the share holds', async () => {
            if (!canRun) return;
            // A changed Nest module lists every order use case.
            const kept = await named(
                ['perform'],
                [],
                3,
                [useCaseFile('Update')],
                USE_CASES.map(useCaseType),
            );
            expect(kept.map((n) => n.file_path)).toEqual([
                useCaseFile('Update'),
                useCaseFile('Cancel'),
                useCaseFile('Create'),
            ]);
        });

        it.each([
            [
                'its module imports every sibling from its own file',
                USE_CASES.map(useCaseFile),
                [useCaseType('Update')],
            ],
            [
                'they all come from one barrel',
                ['src/orders/index.ts'],
                [useCaseType('Update')],
            ],
            [
                'its own class takes every sibling too',
                USE_CASES.map(useCaseFile),
                USE_CASES.map(useCaseType),
            ],
        ])(
            'keeps the method of the class an added line calls into when %s',
            async (_shape, preferFiles, signatureTypes) => {
                if (!canRun) return;
                const kept = await named(
                    ['perform'],
                    [],
                    3,
                    preferFiles,
                    USE_CASES.map(useCaseType),
                    ['src/orders/'],
                    [useCaseType('Update')],
                    signatureTypes,
                );
                expect(kept).toHaveLength(3);
                expect(kept.map((n) => n.file_path)).toContain(
                    useCaseFile('Update'),
                );
            },
        );

        it('ranks the types the changed functions take above the imported files when the receiver has no known class', async () => {
            if (!canRun) return;
            const kept = await named(
                ['perform'],
                [],
                3,
                USE_CASES.map(useCaseFile),
                USE_CASES.map(useCaseType),
                [],
                [],
                [useCaseType('Update')],
            );
            expect(kept.map((n) => n.file_path)).toContain(
                useCaseFile('Update'),
            );
        });

        it('keeps the method of every class the added lines call into, past the share of the name', async () => {
            if (!canRun) return;
            // 12 nodes for 4 names: a share of 3 for the eight `perform`.
            const kept = await named(
                ['perform', 'request', 'execute', 'save'],
                [],
                12,
                [],
                [],
                [],
                USE_CASES.map(useCaseType),
            );
            expect(kept).toHaveLength(12);
            expect(
                kept
                    .filter((n) => n.name === 'perform')
                    .map((n) => n.file_path)
                    .sort(),
            ).toEqual(USE_CASES.map(useCaseFile).sort());
            expect(new Set(kept.map((n) => n.name)).size).toBe(4);
        });

        it('does not let a called class with thousands of same-named methods crowd out the other names', async () => {
            if (!canRun) return;
            const kept = await named(
                ['request', 'clamp', 'save'],
                [],
                9,
                [],
                [],
                [],
                ['ApiClient'],
            );
            expect(kept).toHaveLength(9);
            expect(kept.filter((n) => n.name === 'clamp')).toHaveLength(1);
            // save stays ambiguous: all its definitions are there.
            expect(kept.filter((n) => n.name === 'save')).toHaveLength(3);
        });

        it('reads idx_ast_nodes_repo_name', async () => {
            if (!canRun) return;
            executed.length = 0;
            await named(['clamp'], [], 2000);
            const plan = (
                await dataSource.query(`EXPLAIN ${executed.at(-1)}`, [
                    repoId,
                    ['clamp'],
                    [],
                    2000,
                    [],
                    [],
                    [],
                    [],
                    [],
                ])
            )
                .map((row: Record<string, string>) => row['QUERY PLAN'])
                .join('\n');
            expect(plan).toMatch(/idx_ast_nodes_repo_name/);
        });
    },
);
