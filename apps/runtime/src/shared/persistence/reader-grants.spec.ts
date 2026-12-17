import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';

import { applyReaderGrants, READER_GRANTS_FILE, readGrantsScript } from './reader-grants';

const ROOT = resolve(__dirname, '../../../../..');

/** A client that answers the role lookup and records every statement. */
function client(roleExists: boolean, fail?: Error) {
    const sent: string[] = [];
    return {
        sent,
        query: jest.fn(async (sql: string) => {
            sent.push(sql);
            if (sql.includes('pg_roles')) return { rowCount: roleExists ? 1 : 0, rows: [] };
            if (fail) throw fail;
            return { rowCount: 0, rows: [] };
        }),
    };
}

describe('the reader grants after the migrations', () => {
    it('runs the grants script when the read-only role exists', async () => {
        const c = client(true);
        const log = jest.fn();
        await expect(applyReaderGrants(c as never, () => 'DO $$ BEGIN NULL; END $$;', log)).resolves.toBe('applied');
        expect(c.sent).toEqual(['SELECT 1 FROM pg_roles WHERE rolname = $1', 'DO $$ BEGIN NULL; END $$;']);
        expect(log).toHaveBeenCalledWith('info', 'runtime.reader_grants.applied');
    });

    it('leaves a database without the role as it is', async () => {
        const c = client(false);
        const script = jest.fn(() => 'DO $$ BEGIN NULL; END $$;');
        await expect(applyReaderGrants(c as never, script, jest.fn())).resolves.toBe('no_role');
        expect(c.sent).toEqual(['SELECT 1 FROM pg_roles WHERE rolname = $1']);
        expect(script).not.toHaveBeenCalled();
    });

    it('never stops the boot: a failed grant or a missing script is an alarm', async () => {
        const failed = jest.fn();
        await expect(applyReaderGrants(client(true, new Error('permission denied for schema runtime')) as never, () => 'DO $$ BEGIN NULL; END $$;', failed)).resolves.toBe('failed');
        expect(failed).toHaveBeenCalledWith('warn', 'runtime.reader_grants.failed', { err: 'permission denied for schema runtime', alarm: true });
        const missing = jest.fn();
        await expect(applyReaderGrants(client(true) as never, () => null, missing)).resolves.toBe('no_script');
        expect(missing).toHaveBeenCalledWith('warn', 'runtime.reader_grants.no_script', { file: READER_GRANTS_FILE, alarm: true });
    });

    it('reads the script the repository and the image carry at the same path', () => {
        expect(readGrantsScript(ROOT)).toBe(readFileSync(join(ROOT, READER_GRANTS_FILE), 'utf8'));
        expect(readGrantsScript(join(ROOT, 'nowhere'))).toBeNull();
        const dockerfile = readFileSync(join(ROOT, 'docker/Dockerfile'), 'utf8');
        const controlPlane = dockerfile.slice(dockerfile.indexOf('AS runtime-control-plane'), dockerfile.indexOf('AS runtime-hub'));
        expect(controlPlane).toContain(`COPY --chown=1000:1000 --from=build /usr/src/app/${READER_GRANTS_FILE} ./${READER_GRANTS_FILE}`);
    });

    it('a script that is there but cannot be read is a failed grant, not a missing one', async () => {
        const root = mkdtempSync(join(tmpdir(), 'reader-grants-'));
        try {
            mkdirSync(join(root, READER_GRANTS_FILE), { recursive: true });
            const log = jest.fn();
            await expect(applyReaderGrants(client(true) as never, () => readGrantsScript(root), log)).resolves.toBe('failed');
            expect(log).toHaveBeenCalledWith('warn', 'runtime.reader_grants.failed', expect.objectContaining({ alarm: true }));
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});
