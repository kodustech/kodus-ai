/**
 * An in-memory stand-in for the Mongo connection, for specs of what reads and
 * writes the decision log and the older stores. It counts every write that
 * would change or remove a stored document, so a spec can prove none happens.
 */
type Doc = Record<string, any>;
const pick = (doc: Doc, path: string) =>
    path.split('.').reduce<any>((v, k) => v?.[k], doc);
function matches(doc: Doc, filter: Doc) {
    return Object.entries(filter).every(([path, want]) => {
        const have = pick(doc, path);
        if (want && typeof want === 'object' && '$in' in want)
            return want.$in.includes(have);
        return have === want;
    });
}
function cursor(docs: Doc[]) {
    let rows = [...docs];
    const chain = {
        sort(spec: Doc) {
            const [[key, dir]] = Object.entries(spec);
            rows.sort((a, b) =>
                a[key] > b[key] ? dir : a[key] < b[key] ? -dir : 0,
            );
            return chain;
        },
        limit(n: number) {
            rows = rows.slice(0, n);
            return chain;
        },
        toArray: async () => rows,
    };
    return chain;
}
export function fakeConnection(
    seed: {
        risks?: Doc[];
        reports?: Doc[];
        decisions?: Doc[];
        connections?: Doc[];
    } = {},
) {
    // No prototype: a name such as `toString` is an unknown collection.
    const stores: Record<string, Doc[]> = Object.assign(Object.create(null), {
        deep_scan_accepted_risks: [...(seed.risks ?? [])],
        deep_scan_cloud_reports: [...(seed.reports ?? [])],
        deep_scan_decisions: [...(seed.decisions ?? [])],
        deep_scan_cloud_connections: [...(seed.connections ?? [])],
    });
    const writes = {
        updateOne: jest.fn(),
        deleteOne: jest.fn(),
        deleteMany: jest.fn(),
        replaceOne: jest.fn(),
    };
    const insertOne = jest.fn();
    const collection = (name: string) => {
        const docs = (stores[name] ??= []);
        return {
            find: (filter: Doc = {}) =>
                cursor(docs.filter((d) => matches(d, filter))),
            findOne: async (filter: Doc = {}) =>
                docs.find((d) => matches(d, filter)) ?? null,
            countDocuments: async (filter: Doc = {}) =>
                docs.filter((d) => matches(d, filter)).length,
            createIndex: async () => 'ok',
            insertOne: async (doc: Doc) => {
                insertOne(doc);
                if (
                    name === 'deep_scan_decisions' &&
                    docs.some(
                        (d) =>
                            d.organizationId === doc.organizationId &&
                            d.subjectKey === doc.subjectKey &&
                            d.seq === doc.seq,
                    )
                )
                    throw Object.assign(new Error('E11000'), { code: 11000 });
                docs.push({ ...doc });
                return {};
            },
            ...writes,
        };
    };
    return {
        connection: { collection } as never,
        stores,
        writes,
        insertOne,
        decisions: () => stores.deep_scan_decisions,
    };
}
