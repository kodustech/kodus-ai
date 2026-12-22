import { AstNodesRepoNameIndex2026122100000000 } from '../2026122100000000-AstNodesRepoNameIndex';

describe('AstNodesRepoNameIndex2026122100000000', () => {
    const runner = (transactionActive = false) => {
        const sql: string[] = [];
        return {
            sql,
            queryRunner: {
                isTransactionActive: transactionActive,
                query: jest.fn(async (q: string) => {
                    sql.push(q.trim());
                    return [];
                }),
            } as any,
        };
    };

    it('lifts statement_timeout before the concurrent build, so a role timeout cannot cancel it', async () => {
        const { sql, queryRunner } = runner();

        await new AstNodesRepoNameIndex2026122100000000().up(queryRunner);

        const build = sql.findIndex((q) =>
            q.startsWith('CREATE INDEX CONCURRENTLY'),
        );
        expect(build).toBeGreaterThan(-1);
        expect(sql.indexOf('SET statement_timeout = 0')).toBeGreaterThan(-1);
        expect(sql.indexOf('SET statement_timeout = 0')).toBeLessThan(build);
        expect(sql.indexOf(`SET lock_timeout = '30s'`)).toBeLessThan(build);
    });

    it('lifts statement_timeout before dropping the index too', async () => {
        const { sql, queryRunner } = runner();

        await new AstNodesRepoNameIndex2026122100000000().down(queryRunner);

        const drop = sql.findIndex((q) => q.startsWith('DROP INDEX'));
        expect(sql.indexOf('SET statement_timeout = 0')).toBeLessThan(drop);
        expect(sql[drop]).toBe(
            'DROP INDEX CONCURRENTLY IF EXISTS idx_ast_nodes_repo_name',
        );
    });
});
