import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { sortedMigrationFiles } from './migration-files';

describe('sortedMigrationFiles', () => {
    let dir: string;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'migration-files-'));
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    it('lists .ts and .js files by name, so same-timestamp migrations keep one order', () => {
        for (const name of [
            '2026112400000000-MultipleGitConnections.js',
            '2026112400000000-AddEgressFixedIpOrgParamEnum.js',
            '1700000000000-Init.ts',
        ]) {
            writeFileSync(join(dir, name), '');
        }

        expect(sortedMigrationFiles(dir)).toEqual([
            join(dir, '1700000000000-Init.ts'),
            join(dir, '2026112400000000-AddEgressFixedIpOrgParamEnum.js'),
            join(dir, '2026112400000000-MultipleGitConnections.js'),
        ]);
    });

    it('skips declarations, source maps and folders', () => {
        writeFileSync(join(dir, '1700000000000-Init.js'), '');
        writeFileSync(join(dir, '1700000000000-Init.d.ts'), '');
        writeFileSync(join(dir, '1700000000000-Init.js.map'), '');
        mkdirSync(join(dir, '__tests__'));

        expect(sortedMigrationFiles(dir)).toEqual([
            join(dir, '1700000000000-Init.js'),
        ]);
    });

    it('skips spec and test files, which would stop the run as migrations', () => {
        for (const name of [
            '1700000000000-Init.ts',
            '1700000000000-Init.spec.ts',
            '1700000000000-Init.test.ts',
            '1700000000000-Init.spec.js',
            '1700000000000-Init.test.js',
        ]) {
            writeFileSync(join(dir, name), '');
        }

        expect(sortedMigrationFiles(dir)).toEqual([
            join(dir, '1700000000000-Init.ts'),
        ]);
    });

    it('finds no spec directly in migrations/, which typeORM.factory globs unfiltered', () => {
        const directory = join(__dirname, 'migrations');

        expect(sortedMigrationFiles(directory).length).toBeGreaterThan(100);
        expect(
            readdirSync(directory).filter((name) =>
                /\.(spec|test)\.[jt]s$/.test(name),
            ),
        ).toEqual([]);
    });

    it('returns nothing for a directory that does not exist', () => {
        expect(sortedMigrationFiles(join(dir, 'missing'))).toEqual([]);
    });
});
