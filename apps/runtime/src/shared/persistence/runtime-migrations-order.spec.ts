import { RUNTIME_MIGRATIONS } from './runtime-schema';

// A process applies the migrations whose version is not in runtime.schema_migrations, keyed by version alone: a second
// migration under a version already applied never runs on that database, and on a fresh one its row insert collides.
describe('RUNTIME_MIGRATIONS', () => {
    it('gives every migration its own version, in increasing order', () => {
        const versions = RUNTIME_MIGRATIONS.map((m) => m.version);
        const repeated = versions.filter((v, i) => versions.indexOf(v) !== i);
        expect(repeated).toEqual([]);
        expect(versions).toEqual([...versions].sort((a, b) => a - b));
    });
});

describe('the migrations a merge renumbered (76-80)', () => {
    // Branches recorded these versions under other names (77 was the claim memory on one, 76 the OpenBao secrets_at on
    // another); the runner skips a version by number, so a database from either would miss a table or a column. A later
    // migration repeats them, all IF NOT EXISTS.
    it('are repeated by a later migration, each one idempotent', () => {
        const renumbered = RUNTIME_MIGRATIONS.filter((m) => m.version >= 76 && m.version <= 80);
        expect(renumbered.map((m) => m.version)).toEqual([76, 77, 78, 79, 80]);
        const later = RUNTIME_MIGRATIONS.filter((m) => m.version > 80);
        for (const m of renumbered) {
            expect(later.some((l) => l.sql.includes(m.sql))).toBe(true);
            for (const stmt of m.sql.split(';').map((s) => s.trim()).filter(Boolean)) expect(stmt).toMatch(/IF NOT EXISTS/);
        }
    });
});
