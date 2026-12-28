import { readFileSync } from 'node:fs';
import { MongoClient } from 'mongodb';

type Usage = Record<'input' | 'cacheRead' | 'cacheWrite' | 'output', number>;
type Breakdown = Record<keyof Usage, { tokens: number; usd: number }>;
const categories = ['input', 'cacheRead', 'cacheWrite', 'output'] as const;
type Charge = {
    tokens?: Usage;
    modelId?: string;
    receipt?: {
        upstream: string;
        pricing?: {
            inputPerMillion: number;
            outputPerMillion: number;
            cacheReadPerMillion?: number;
            cacheWritePerMillion?: number;
        };
    };
    amountUsd: number;
    status: string;
};

function micros(value: number) {
    const result = Math.round(value * 1e6);
    if (!Number.isFinite(value) || value < 0 || !Number.isSafeInteger(result))
        throw new Error('Invalid USD amount');
    return result;
}

export async function reconcile(
    statement: { upstream: string; usd: number; breakdown?: Breakdown }[],
    charges: AsyncIterable<Charge> | Charge[],
) {
    const checks = new Map<
        string,
        { expected: Breakdown; actual: Breakdown; missing: boolean }
    >();
    const vendors = new Map<
        string,
        {
            invoice: number | null;
            journal: number;
            debited: number;
            unsettled: number;
        }
    >();
    const empty = () => ({
        invoice: null,
        journal: 0,
        debited: 0,
        unsettled: 0,
    });
    if (!Array.isArray(statement) || !statement.length)
        throw new Error('Missing statement');
    for (const { upstream, usd, breakdown } of statement) {
        if (
            !['silk', 'wafer', 'refuseless', 'fireworks'].includes(upstream) ||
            vendors.has(upstream)
        )
            throw new Error('Invalid or duplicate supplier');
        if (breakdown !== undefined) {
            const actual = {} as Breakdown;
            for (const key of categories) {
                const { tokens, usd: cost } = breakdown[key];
                if (!Number.isSafeInteger(tokens) || tokens < 0)
                    throw new Error('Invalid token count');
                micros(cost);
                actual[key] = { tokens: 0, usd: 0 };
            }
            checks.set(upstream, {
                expected: breakdown,
                actual,
                missing: false,
            });
        }
        vendors.set(upstream, { ...empty(), invoice: micros(usd) });
    }
    for await (const charge of charges) {
        const key =
            charge.receipt?.upstream ??
            (charge.modelId?.startsWith('fireworks/')
                ? 'fireworks'
                : 'unattributed');
        const row = vendors.get(key) ?? empty();
        const check = checks.get(key);
        if (check) {
            const p = charge.receipt?.pricing;
            const t = charge.tokens;
            if (!p || !t) check.missing = true;
            else {
                const rates = {
                    input: p.inputPerMillion,
                    cacheRead: p.cacheReadPerMillion ?? p.inputPerMillion,
                    cacheWrite: p.cacheWritePerMillion ?? p.inputPerMillion,
                    output: p.outputPerMillion,
                };
                for (const category of categories) {
                    const count =
                        category === 'input'
                            ? Math.max(0, t.input - t.cacheRead - t.cacheWrite)
                            : t[category];
                    if (!Number.isSafeInteger(count) || count < 0)
                        throw new Error('Invalid journal usage');
                    check.actual[category].tokens += count;
                    check.actual[category].usd +=
                        (count * rates[category]) / 1e6;
                }
            }
        }
        const amount = micros(charge.amountUsd);
        row.journal += amount;
        if (charge.status === 'debited') row.debited += amount;
        else row.unsettled++;
        vendors.set(key, row);
    }
    return Array.from(vendors, ([upstream, row]) => {
        const check = checks.get(upstream);
        const differences = check
            ? categories.filter(
                  (k) =>
                      check.missing ||
                      check.actual[k].tokens !== check.expected[k].tokens ||
                      micros(check.actual[k].usd) !==
                          micros(check.expected[k].usd),
              )
            : [];
        return {
            ...(check && { differences }),
            upstream,
            ...row,
            matched:
                !differences.length &&
                row.invoice === row.journal &&
                !row.unsettled &&
                row.debited === row.journal,
        };
    });
}

async function main() {
    const [day, file] = process.argv.slice(2);
    const start = new Date(day + 'T00:00:00Z');
    const uri = process.env.RECONCILE_MONGODB_URI;
    if (!uri || start.toISOString().slice(0, 10) !== day)
        throw new Error('Missing date or database');
    const statement = JSON.parse(readFileSync(file, 'utf8'));
    const client = new MongoClient(uri);
    try {
        const charges = client
            .db()
            .collection<Charge>('kodus_credit_charges')
            .find(
                {
                    spanAt: {
                        $gte: start,
                        $lt: new Date(start.getTime() + 86400000),
                    },
                },
                {
                    projection: {
                        'receipt.upstream': 1,
                        'receipt.pricing': 1,
                        'tokens': 1,
                        'modelId': 1,
                        'amountUsd': 1,
                        'status': 1,
                        '_id': 0,
                    },
                    maxTimeMS: 60000,
                },
            );
        const rows = await reconcile(statement, charges);
        console.log(JSON.stringify({ day, unit: 'microUSD', rows }));
        if (rows.some((r) => !r.matched)) process.exitCode = 1;
    } finally {
        await client.close();
    }
}

if (require.main === module)
    void main().catch(() => {
        console.error(
            'Reconciliation failed. Check UTC date, supplier statement and read-only database connection.',
        );
        process.exitCode = 2;
    });
