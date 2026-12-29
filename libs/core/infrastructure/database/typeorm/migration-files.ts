import { readdirSync } from 'fs';
import { join } from 'path';

/**
 * The migration files of a directory, sorted by file name.
 *
 * TypeORM runs pending migrations by the timestamp in the class name, and
 * migrations that share a timestamp in the order their files were found.
 * That order came from the glob library (`glob` in TypeORM 0.3, `tinyglobby`
 * in 1.x) and from the file system's directory order, so it differed
 * between versions and between macOS and Linux. Listing the files sorted
 * makes ties run in file-name order everywhere.
 *
 * Test files are skipped: a spec left in the directory would otherwise be
 * loaded as a migration, and its top-level `describe` stops the whole run.
 */
export function sortedMigrationFiles(directory: string): string[] {
    let entries: string[];
    try {
        entries = readdirSync(directory);
    } catch {
        // Same as a glob that matches nothing (e.g. inside a bundle).
        return [];
    }
    return entries
        .filter(
            (name) =>
                (name.endsWith('.ts') || name.endsWith('.js')) &&
                !name.endsWith('.d.ts') &&
                !/\.(spec|test)\.[jt]s$/.test(name),
        )
        .sort()
        .map((name) => join(directory, name));
}
