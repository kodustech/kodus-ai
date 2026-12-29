import { AstNodesRepoNameIndex2026122100000000 } from '../2026122100000000-AstNodesRepoNameIndex';

describe('AstNodesRepoNameIndex2026122100000000', () => {
    const runner = (transactionActive = false, invalidIndex = false) => {
        const sql: string[] = [];
        return {
            sql,
            queryRunner: {
                isTransactionActive: transactionActive,
                query: jest.fn(async (q: string) => {
                    sql.push(q.trim());
                    return invalidIndex && q.includes('pg_index') ? [1] : [];
                }),
            } as any,
        };
    };

    // The session's lock_timeout when the statement at `index` runs.
    const lockTimeoutAt = (sql: string[], index: number) =>
        sql
            .slice(0, index)
            .filter((q) => q.startsWith('SET lock_timeout'))
            .pop();

    it('lifts statement_timeout before the concurrent build, so a role timeout cannot cancel it', async () => {
        const { sql, queryRunner } = runner();

        await new AstNodesRepoNameIndex2026122100000000().up(queryRunner);

        const build = sql.findIndex((q) =>
            q.startsWith('CREATE INDEX CONCURRENTLY'),
        );
        expect(build).toBeGreaterThan(-1);
        expect(sql.indexOf('SET statement_timeout = 0')).toBeGreaterThan(-1);
        expect(sql.indexOf('SET statement_timeout = 0')).toBeLessThan(build);
    });

    it('builds with no lock_timeout, which also bounds the wait for older transactions', async () => {
        const { sql, queryRunner } = runner();

        await new AstNodesRepoNameIndex2026122100000000().up(queryRunner);

        const build = sql.findIndex((q) =>
            q.startsWith('CREATE INDEX CONCURRENTLY'),
        );
        expect(lockTimeoutAt(sql, build)).toBe('SET lock_timeout = 0');
    });

    it('drops an invalid index concurrently and builds it again, both with no lock_timeout', async () => {
        const { sql, queryRunner } = runner(false, true);

        await new AstNodesRepoNameIndex2026122100000000().up(queryRunner);

        const drop = sql.findIndex((q) => q.startsWith('DROP INDEX'));
        const build = sql.findIndex((q) =>
            q.startsWith('CREATE INDEX CONCURRENTLY'),
        );
        expect(drop).toBeGreaterThan(-1);
        expect(drop).toBeLessThan(build);
        expect(sql[drop]).toBe(
            'DROP INDEX CONCURRENTLY IF EXISTS idx_ast_nodes_repo_name',
        );
        expect(lockTimeoutAt(sql, drop)).toBe('SET lock_timeout = 0');
        expect(lockTimeoutAt(sql, build)).toBe('SET lock_timeout = 0');
    });

    it('lifts statement_timeout before dropping the index too', async () => {
        const { sql, queryRunner } = runner();

        await new AstNodesRepoNameIndex2026122100000000().down(queryRunner);

        const drop = sql.findIndex((q) => q.startsWith('DROP INDEX'));
        expect(sql.indexOf('SET statement_timeout = 0')).toBeLessThan(drop);
        expect(lockTimeoutAt(sql, drop)).toBe(`SET lock_timeout = '30s'`);
        expect(sql[drop]).toBe(
            'DROP INDEX CONCURRENTLY IF EXISTS idx_ast_nodes_repo_name',
        );
    });
});
