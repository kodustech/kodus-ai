import { DataSource, EntityManager, Equal, In, IsNull } from 'typeorm';

import {
    hasNullishWhereValue,
    KodusDataSource,
    V03_WHERE_VALUES_BEHAVIOR,
    V03WhereEntityManager,
} from './kodus-data-source';

describe('hasNullishWhereValue', () => {
    it.each([
        [{ id: undefined }],
        [{ id: 1, name: null }],
        [{ org: { uuid: undefined } }],
        [[{ id: 1 }, { id: undefined }]],
    ])('flags %j', (criteria) => {
        expect(hasNullishWhereValue(criteria)).toBe(true);
    });

    it.each([
        [{ id: 1 }],
        [{ org: { uuid: 'a' } }],
        [{ deletedAt: IsNull() }],
        [{ id: In([1, 2]) }],
        [{ id: Equal(3) }],
        [{ createdAt: new Date() }],
        ['uuid-1'],
        [['uuid-1', 'uuid-2']],
        [undefined],
    ])('does not flag %j', (criteria) => {
        expect(hasNullishWhereValue(criteria)).toBe(false);
    });

    it('treats entity instances as leaves, like TypeORM does', () => {
        class Row {
            id = 1;
            name: string | null = null;
        }
        expect(hasNullishWhereValue(new Row())).toBe(false);
    });
});

describe('KodusDataSource', () => {
    const options = {
        type: 'postgres' as const,
        host: 'localhost',
        entities: [],
    };

    it('defaults invalidWhereValuesBehavior to the 0.3 read semantics', () => {
        const ds = new KodusDataSource(options);
        expect(ds.options.invalidWhereValuesBehavior).toEqual(
            V03_WHERE_VALUES_BEHAVIOR,
        );
    });

    it('lets an explicit invalidWhereValuesBehavior win', () => {
        const ds = new KodusDataSource({
            ...options,
            invalidWhereValuesBehavior: { null: 'throw', undefined: 'throw' },
        });
        expect(ds.options.invalidWhereValuesBehavior).toEqual({
            null: 'throw',
            undefined: 'throw',
        });
    });

    it('uses the 0.3 write manager for the root and per-runner managers', () => {
        const ds = new KodusDataSource(options);
        expect(ds.manager).toBeInstanceOf(V03WhereEntityManager);
        expect(ds.createEntityManager()).toBeInstanceOf(V03WhereEntityManager);
        // Still an EntityManager for every TypeORM/Nest instance check.
        expect(ds.manager).toBeInstanceOf(EntityManager);
        expect(ds).toBeInstanceOf(DataSource);
    });
});
