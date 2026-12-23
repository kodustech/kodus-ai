import { UpdateQueryBuilder } from 'typeorm';

import { ENTITIES } from '@libs/core/infrastructure/database/typeorm/entities';
import { KodusDataSource } from '@libs/core/infrastructure/database/typeorm/kodus-data-source';

import { AuthRepository } from './auth.repository';
import { AuthModel } from './schemas/auth.model';

/**
 * The statements the repository sends, built by TypeORM from the product's
 * own entities. No connection is opened: the statement is read where it
 * would be executed.
 */
describe('AuthRepository, what each write sends', () => {
    const sent: Array<{ sql: string; params: unknown[] }> = [];
    let affected = 1;
    let repository: AuthRepository;

    beforeAll(async () => {
        const dataSource = new KodusDataSource({
            type: 'postgres',
            entities: ENTITIES,
        } as any);
        await (dataSource as any).buildMetadatas();
        repository = new AuthRepository(dataSource.getRepository(AuthModel));

        jest.spyOn(
            UpdateQueryBuilder.prototype as any,
            'execute',
        ).mockImplementation(async function (this: any) {
            const [sql, params] = this.getQueryAndParameters();
            sent.push({ sql, params });
            return { affected, raw: [], generatedMaps: [] };
        });
    });

    beforeEach(() => {
        sent.length = 0;
        affected = 1;
    });

    afterAll(() => jest.restoreAllMocks());

    describe('a renewal exchanging a token', () => {
        it('turns only a token that is still unused, and records when', async () => {
            const before = Date.now();

            await expect(repository.spendRefreshToken('row-1')).resolves.toBe(
                true,
            );

            expect(sent).toHaveLength(1);
            const [{ sql, params }] = sent;
            expect(sql).toMatch(/^UPDATE "auth" SET /);
            expect(sql).toMatch(/WHERE \("uuid" = \$\d+ AND "used" = \$\d+\)$/);
            expect(sql).toMatch(/"rotatedAt" = \$\d+/);
            expect(params).toEqual(
                expect.arrayContaining([true, 'row-1', false]),
            );
            const when = params.find((p) => p instanceof Date) as Date;
            expect(when.getTime()).toBeGreaterThanOrEqual(before);
            expect(when.getTime()).toBeLessThanOrEqual(Date.now());
        });

        it('writes nothing but the exchange: no token, no stored time comes back from the caller', async () => {
            await repository.spendRefreshToken('row-1');

            const [{ sql }] = sent;
            const assigned = sql
                .slice(sql.indexOf(' SET ') + 5, sql.indexOf(' WHERE '))
                .split(', ')
                .map((part) => part.split(' = ')[0]);
            expect(assigned.sort()).toEqual(
                ['"rotatedAt"', '"updatedAt"', '"used"'].sort(),
            );
            expect(sql).toContain('"updatedAt" = CURRENT_TIMESTAMP');
        });

        it('tells the request that came second that it exchanged nothing', async () => {
            affected = 0;

            await expect(repository.spendRefreshToken('row-1')).resolves.toBe(
                false,
            );
        });

        it('sends nothing for a row that has no id', async () => {
            await expect(
                repository.spendRefreshToken(undefined as any),
            ).resolves.toBe(false);
            expect(sent).toEqual([]);
        });
    });

    describe('a session that is ended', () => {
        it('is marked used without a renewal time', async () => {
            await repository.endRefreshToken('row-1');

            const [{ sql, params }] = sent;
            expect(sql).toMatch(/WHERE \("uuid" = \$\d+ AND "used" = \$\d+\)$/);
            expect(sql).not.toContain('rotatedAt');
            expect(params).toEqual([true, 'row-1', false]);
        });
    });

    describe('every session of an account ended', () => {
        it('ends the live rows and clears the renewal time of the exchanged ones, of that account only', async () => {
            await repository.revokeAllForUser('user-1');

            const [{ sql, params }] = sent;
            expect(sql).toContain('"used" = $1');
            expect(sql).toContain('"rotatedAt" = $2');
            expect(sql).toMatch(
                /WHERE "userUuid" = \$3 AND \("used" = false OR "rotatedAt" IS NOT NULL\)$/,
            );
            expect(params).toEqual([true, null, 'user-1']);
        });

        it('sends nothing without an account', async () => {
            await repository.revokeAllForUser(undefined as any);

            expect(sent).toEqual([]);
        });
    });
});
