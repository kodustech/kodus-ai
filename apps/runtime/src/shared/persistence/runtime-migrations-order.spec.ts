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
