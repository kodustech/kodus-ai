import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// The boot unit that starts the cell again after a unit it requires failed its first start (cell-start-retry.sh), run in
// a real shell against a fake systemctl: what it reads (the cell's state, the queued jobs, the failed units) comes from
// files, and every call it makes is recorded.

const SCRIPT = join(__dirname, 'cell-start-retry.sh');

describe('cell-start-retry kick', () => {
    let root: string;
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'kodus-cell-retry-'));
        writeFileSync(join(root, 'state'), 'inactive');
        writeFileSync(join(root, 'jobs'), '');
        writeFileSync(join(root, 'failed'), '');
        const fake = join(root, 'systemctl');
        writeFileSync(
            fake,
            `#!/bin/sh
echo "$*" >> "${root}/calls"
case "$1" in
  show) cat "${root}/state" ;;
  list-jobs) cat "${root}/jobs" ;;
  --failed) cat "${root}/failed" ;;
esac
`,
        );
        chmodSync(fake, 0o755);
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    const kick = (max = 3) => {
        const r = spawnSync('bash', [SCRIPT, 'kick'], {
            env: { ...process.env, KODUS_SYSTEMCTL: join(root, 'systemctl'), KODUS_CELL_START_RETRY_STATE: join(root, 'run'), KODUS_CELL_START_RETRY_MAX: String(max) },
        });
        return { code: r.status, out: r.stderr.toString() };
    };
    const calls = () => (existsSync(join(root, 'calls')) ? readFileSync(join(root, 'calls'), 'utf8').trim().split('\n') : []);
    const starts = () => calls().filter((c) => c === 'start --no-block kodus-cell.service').length;

    it('starts the cell again when its start job failed on a dependency, and names the failed unit', () => {
        writeFileSync(join(root, 'failed'), 'kodus-cell-egress.service loaded failed failed Kody Runtime egress\n');
        const r = kick();
        expect(r.code).toBe(0);
        expect(r.out).toContain('cell.start_retry attempt=1/3');
        expect(r.out).toContain('failed_units=[kodus-cell-egress.service]');
        expect(calls()).toContain('reset-failed');
        expect(starts()).toBe(1);
    });

    it('stops for good once the cell is active, so a later stop (an update, a seal) is never fought', () => {
        kick();
        writeFileSync(join(root, 'state'), 'active');
        expect(kick().out).toContain('cell.start_retry.recovered attempts=1');
        writeFileSync(join(root, 'state'), 'inactive');
        kick();
        expect(starts()).toBe(1);
    });

    it('does nothing on a healthy boot: the cell already active, no start and no log line', () => {
        writeFileSync(join(root, 'state'), 'active');
        const r = kick();
        expect(r.out).toBe('');
        expect(starts()).toBe(0);
    });

    it('waits while a start of the cell is queued (enroll waiting for the fleet) or the cell is activating', () => {
        writeFileSync(join(root, 'jobs'), '123 kodus-cell.service start waiting\n');
        kick();
        writeFileSync(join(root, 'jobs'), '');
        writeFileSync(join(root, 'state'), 'activating');
        kick();
        expect(starts()).toBe(0);
    });

    it('gives up after the limit of starts in a boot and says which units failed', () => {
        writeFileSync(join(root, 'failed'), 'kodus-cell-enroll.service loaded failed failed enroll\n');
        for (let i = 0; i < 3; i++) expect(kick().code).toBe(0);
        const last = kick();
        expect(last.code).toBe(1);
        expect(last.out).toContain('cell.start_retry.gave_up attempts=3 failed_units=[kodus-cell-enroll.service]');
        kick();
        expect(starts()).toBe(3);
    });

    it('never logs a failed unit name that is not a unit name', () => {
        writeFileSync(join(root, 'failed'), 'bad$(name).service loaded failed failed x\nkodus-cell-injector.service loaded failed failed y\n');
        expect(kick().out).toContain('failed_units=[kodus-cell-injector.service]');
    });
});
