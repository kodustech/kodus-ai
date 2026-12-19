import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import type { PoolClient } from 'pg';

/**
 * The product API's read-only role and what it may read: scripts/runtime/runtime-reader-grants.sql (SELECT only, no
 * write of any kind). The schema runner applies it after the migrations on every boot, so a release whose migration
 * adds a table the API reads never waits for someone to run the script (the API answered 500 on those reads until then).
 * The script is idempotent and grants only what it lists; a database without the role (a dev or self-hosted stack that
 * reads with its own user) is left as it is.
 */
export const READER_ROLE = 'kodus_runtime_reader';
export const READER_GRANTS_FILE = 'scripts/runtime/runtime-reader-grants.sql';

export type ReaderGrantsOutcome = 'applied' | 'no_role' | 'no_script' | 'failed';
type Log = (level: 'info' | 'warn', msg: string, extra?: Record<string, unknown>) => void;

/**
 * The script as the image carries it (docker/Dockerfile copies it beside dist), null when it is not there. A file that
 * is there but cannot be read throws, and applyReaderGrants reports it as `failed`.
 */
export function readGrantsScript(root = process.cwd()): string | null {
    const file = join(root, READER_GRANTS_FILE);
    return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

const logLine: Log = (level, msg, extra = {}) => process.stdout.write(`${JSON.stringify({ level, msg, ...extra })}\n`);

/**
 * Applies the reader grants. Never throws: a boot does not stop on a grant, it says so (`alarm`) and the API's reads
 * of a new table fail as they did before, until the next boot or a manual run of the script.
 */
export async function applyReaderGrants(client: Pick<PoolClient, 'query'>, readScript: () => string | null = readGrantsScript, log: Log = logLine): Promise<ReaderGrantsOutcome> {
    try {
        const role = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [READER_ROLE]);
        if (!role.rowCount) return 'no_role';
        const sql = readScript();
        if (!sql) {
            log('warn', 'runtime.reader_grants.no_script', { file: READER_GRANTS_FILE, alarm: true });
            return 'no_script';
        }
        await client.query(sql);
        log('info', 'runtime.reader_grants.applied');
        return 'applied';
    } catch (e) {
        log('warn', 'runtime.reader_grants.failed', { err: (e as Error).message, alarm: true });
        return 'failed';
    }
}
