import { readdirSync, readFileSync } from 'fs';
import { join, resolve } from 'path';

// The API reads the Runtime database as kodus_runtime_reader, with only the
// grants of scripts/runtime/runtime-reader-grants.sql (applied after the
// Runtime's first boot of each release). A reader of a table that script does
// not grant answers 503 in production while every unit test passes, since
// those never use the role: every Runtime table a product reader names must
// be granted there.
const ROOT = resolve(__dirname, '../../../..');
const GRANTS = readFileSync(join(ROOT, 'scripts/runtime/runtime-reader-grants.sql'), 'utf8');
const READER_DIRS = ['libs/runtime/api/infrastructure', 'libs/runtime/run/adapters', 'libs/runtime-publish'];

function sources(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const path = join(dir, e.name);
        if (e.isDirectory()) return e.name === '__tests__' || e.name === 'node_modules' ? [] : sources(path);
        return e.name.endsWith('.ts') && !e.name.endsWith('.spec.ts') ? [path] : [];
    });
}

describe('the Runtime reader role', () => {
    it('is granted every Runtime table the product readers name', () => {
        const named = new Set<string>();
        for (const file of READER_DIRS.flatMap((d) => sources(join(ROOT, d))))
            for (const m of readFileSync(file, 'utf8').matchAll(/\bruntime\.(runtime_[a-z_]+)\b/g)) named.add(m[1]);
        expect(named.size).toBeGreaterThan(10);
        const granted = new Set([...GRANTS.matchAll(/'(runtime_[a-z_]+)'|runtime\.(runtime_[a-z_]+)/g)].map((m) => m[1] ?? m[2]));
        expect([...named].filter((t) => !granted.has(t)).sort()).toEqual([]);
    });

    // Finding (QA): the environment screen read runtime_env_templates columns the script did not grant (main_sha,
    // ready_at, failure...), so every view logged `permission denied` and left out the template's state. A table
    // granted by column must grant every column a product reader names.
    it('is granted every column the product readers name on a table granted by column', () => {
        const byColumn = new Map<string, Set<string>>();
        for (const m of GRANTS.matchAll(/GRANT SELECT \(([^)]+)\) ON runtime\.(runtime_[a-z_]+)/g))
            byColumn.set(m[2], new Set(m[1].split(',').map((c) => c.trim())));
        expect(byColumn.has('runtime_env_templates')).toBe(true);

        const missing: string[] = [];
        for (const file of READER_DIRS.flatMap((d) => sources(join(ROOT, d)))) {
            // Template literals, paired from the start of the file; only those naming a Runtime table are queries.
            for (const [, raw] of readFileSync(file, 'utf8').matchAll(/`([^`]*)`/g)) {
                if (!/\bruntime\.runtime_[a-z_]+/.test(raw)) continue;
                // String literals and interpolations are not columns.
                const sql = raw.replace(/'[^']*'/g, ' ').replace(/\$\{[^}]*\}/g, ' ');
                const tables = [...sql.matchAll(/\bruntime\.(runtime_[a-z_]+)(?:\s+(?:AS\s+)?([a-z]\w*))?/gi)].map((m) => ({ table: m[1], alias: m[2] }));
                for (const { table, alias } of tables) {
                    const granted = byColumn.get(table);
                    if (!granted) continue;
                    const used = new Set<string>();
                    const realAlias = alias && !SQL_WORDS.has(alias.toLowerCase()) ? alias : undefined;
                    if (realAlias) {
                        for (const m of sql.matchAll(new RegExp(`\\b${realAlias}\\.([a-z_][a-z0-9_]*)`, 'g'))) used.add(m[1]);
                    } else if (tables.length === 1) {
                        for (const m of sql.replace(/\bruntime\.runtime_[a-z_]+/g, ' ').matchAll(/\b[a-z_][a-z0-9_]*\b/g))
                            if (!SQL_WORDS.has(m[0])) used.add(m[0]);
                    }
                    for (const c of used) if (!granted.has(c)) missing.push(`${table}.${c} (${file.slice(ROOT.length + 1)})`);
                }
            }
        }
        expect([...new Set(missing)].sort()).toEqual([]);
    });
});

/** SQL words and functions the readers use, never a column. */
const SQL_WORDS = new Set(
    'select from where and or not is null order by desc asc limit like escape in any exists interval now as left join on count coalesce max min true false between distinct case when then else end group having offset all'.split(' '),
);
