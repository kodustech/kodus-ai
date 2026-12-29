import { loadRuntimeConfig } from '../../shared/config';
import { DEFAULT_SHARD_TIMEOUT_MS } from './suite-config';
import { RERUN_TIMEOUT_MS } from './suite-engine';
import { RUN_TIMEOUT_MS, SUITE_STAGE_BUDGET_MS, SUITE_STAGE_HARD_MS, SUITE_STAGE_MARGIN_MS, suiteDeadlineOf } from '../run/run-orchestrator';

// One rule decides how long a Run's shard waits for the PR image: the suite's deadline (the worker hands it to the hub as
// `prImageDeadlineAt`). The hub's own cap only serves a caller with no deadline.
describe('the suite stage deadline', () => {
    const start = '2026-12-01T10:00:00.000Z';
    const minutes = (iso: string) => (Date.parse(iso) - Date.parse(start)) / 60_000;

    it('is sized from the path (the build budget, the shards at their cap, the re-run phase), not a flat 40 min', () => {
        expect(SUITE_STAGE_BUDGET_MS).toBe(RUN_TIMEOUT_MS + DEFAULT_SHARD_TIMEOUT_MS + RERUN_TIMEOUT_MS);
        expect(minutes(suiteDeadlineOf(start))).toBe((SUITE_STAGE_BUDGET_MS - SUITE_STAGE_MARGIN_MS) / 60_000);
        // A first shard ready at +35 min (dev 2026-12-02) still has its whole 25 min cap before the deadline.
        expect(minutes(suiteDeadlineOf(start))).toBeGreaterThanOrEqual(35 + DEFAULT_SHARD_TIMEOUT_MS / 60_000);
    });

    it('never passes the hard upper bound', () => {
        expect(minutes(suiteDeadlineOf(start))).toBeLessThanOrEqual(SUITE_STAGE_HARD_MS / 60_000);
    });

    it("the hub's own cap for a caller with no deadline stays inside the hard bound", () => {
        expect(loadRuntimeConfig({}).prImageWaitMs).toBeLessThanOrEqual(SUITE_STAGE_HARD_MS);
    });
});
