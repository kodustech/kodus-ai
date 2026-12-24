import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * A caught failure is reported through the logger, never printed whole. A
 * database error carries the values its statement bound and an HTTP client
 * error carries the request's headers; the logger's serializer keeps both
 * out of the output (sql-bound-values.security.spec.ts,
 * axios-error-redaction.security.spec.ts), `console` does not.
 */
describe('caught failures are reported through the logger', () => {
    const ROOT = join(__dirname, '..', '..', '..');
    const SOURCES = [
        'libs',
        'apps/api/src',
        'apps/worker/src',
        'apps/webhooks/src',
    ];
    const PRINTED_WHOLE =
        /console\.(log|error|warn|info|debug)\(\s*(error|err|e)\s*\)/;
    // Maps a row to an entity: no statement and no request is involved.
    const ALLOWED = new Set([
        'libs/core/infrastructure/repositories/mappers.ts',
    ]);

    const files = (dir: string): string[] =>
        readdirSync(dir).flatMap((name) => {
            const path = join(dir, name);
            if (statSync(path).isDirectory()) {
                return [
                    'node_modules',
                    'dist',
                    'scripts',
                    'test',
                    '__tests__',
                ].includes(name)
                    ? []
                    : files(path);
            }
            return /\.ts$/.test(name) && !/\.(spec|test|d)\.ts$/.test(name)
                ? [path]
                : [];
        });

    it('no source file prints a caught error with console', () => {
        const offenders = SOURCES.flatMap((source) => files(join(ROOT, source)))
            .map((path) => relative(ROOT, path))
            .filter((path) => !ALLOWED.has(path))
            .flatMap((path) =>
                readFileSync(join(ROOT, path), 'utf8')
                    .split('\n')
                    .map((line, index) => ({
                        line,
                        at: `${path}:${index + 1}`,
                    }))
                    .filter(
                        ({ line }) =>
                            PRINTED_WHOLE.test(line) &&
                            !/^\s*(\/\/|\*)/.test(line),
                    )
                    .map(({ at }) => at),
            );

        expect(offenders).toEqual([]);
    });
});
