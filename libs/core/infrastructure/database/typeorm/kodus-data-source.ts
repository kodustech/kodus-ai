import {
    DataSource,
    DataSourceOptions,
    EntityManager,
    QueryRunner,
} from 'typeorm';

/**
 * TypeORM 1.x changed what a `null` or `undefined` value inside a where
 * criteria means, and Kodus relies on the 0.3 meaning in both directions:
 *
 * - Reads (find, findOne, count, exists, setFindOptions): 0.3 skipped the
 *   key. Repositories pass optional filters straight through
 *   (`where: filter`), so 1.x's default (`throw`) would turn every partial
 *   filter into an error. `ignore` keeps the 0.3 read.
 * - Writes (update, delete, softDelete, restore, increment, decrement):
 *   0.3 rendered the key as `column = NULL`, which is never true, so the
 *   write matched nothing. 1.x strips the key under `ignore` instead, which
 *   would widen `delete({ organizationId, integrationId: undefined })` to
 *   every row of the organization. {@link V03WhereEntityManager} keeps the
 *   0.3 write.
 *
 * Measured on Postgres with both versions (0.3.31 unconfigured vs 1.1.3 with
 * this class): identical row counts for every case.
 */
export const V03_WHERE_VALUES_BEHAVIOR = {
    null: 'ignore',
    undefined: 'ignore',
} as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object') {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/**
 * True when a plain-object criteria (or an OR-array of them) holds a null or
 * undefined value at any depth. FindOperators, dates, buffers and entity
 * instances are leaves: TypeORM never normalized inside them.
 */
export function hasNullishWhereValue(criteria: unknown): boolean {
    if (Array.isArray(criteria)) {
        return criteria.some(hasNullishWhereValue);
    }
    if (!isPlainObject(criteria)) {
        return false;
    }
    return Object.values(criteria).some(
        (value) =>
            value === null ||
            value === undefined ||
            (isPlainObject(value) && hasNullishWhereValue(value)),
    );
}

export class V03WhereEntityManager extends EntityManager {
    protected override normalizeAndValidateWhereCriteria(
        criteria: any,
        methodName: string,
    ): { criteria: any; isPrimitive: boolean } {
        if (hasNullishWhereValue(criteria)) {
            // Same path 0.3 took: the raw criteria goes to `.where()`, which
            // renders the nullish key as `= NULL` and matches no row.
            this.dataSource.logger.log(
                'warn',
                `${methodName}() criteria has a null/undefined value; it matches no rows (TypeORM 0.3 semantics)`,
            );
            return { criteria, isPrimitive: false };
        }
        return super.normalizeAndValidateWhereCriteria(criteria, methodName);
    }
}

/**
 * The DataSource every Kodus Postgres connection uses (Nest modules via
 * `dataSourceFactory`, and the CLI data sources for migrations and seeds).
 */
export class KodusDataSource extends DataSource {
    constructor(options: DataSourceOptions) {
        super({
            invalidWhereValuesBehavior: V03_WHERE_VALUES_BEHAVIOR,
            ...options,
        } as DataSourceOptions);
    }

    override createEntityManager(queryRunner?: QueryRunner): EntityManager {
        // Runs for every query without an explicit runner. Mongo/sql.js
        // managers are other classes (EntityManagerFactory branches the same
        // way); only the SQL one is swapped, without building the default.
        const type = this.driver.options.type;
        if (type === 'mongodb' || type === 'sqljs') {
            return super.createEntityManager(queryRunner);
        }
        return new V03WhereEntityManager(this, queryRunner);
    }
}

/** `dataSourceFactory` for TypeOrmModule: every module gets the 0.3 where. */
export const kodusDataSourceFactory = async (
    options: DataSourceOptions,
): Promise<DataSource> => new KodusDataSource(options);
