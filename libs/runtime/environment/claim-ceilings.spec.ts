import { CELL_FEATURES } from '../protocol/messages';
import { CLAIM_CEILING_FALLBACK_MINUTES, CLAIM_CEILING_FEATURE_GATES, HARD_EXPIRY_MINUTES, LEASE_TTL_MINUTES, READY_TIMEOUT_MINUTES, RELEASED_CELL_CEILINGS } from './environment-runtime';
import { setupBootMsOf } from '../run/environment-setup';

// Every wait on a claim comes from its ceiling: a boot the hub still waits
// for is never one the cell already destroyed, and the lease never outlives it.
describe('claim ceilings', () => {
    const consumers = Object.keys(HARD_EXPIRY_MINUTES) as Array<keyof typeof HARD_EXPIRY_MINUTES>;

    it.each(consumers)('%s: the hub stops waiting for claim.ready before the ceiling', (c) => {
        expect(READY_TIMEOUT_MINUTES[c]).toBeGreaterThan(0);
        expect(READY_TIMEOUT_MINUTES[c]).toBeLessThan(HARD_EXPIRY_MINUTES[c]);
    });

    // dev 2026-11-28: a 45 min first lease under a 75 min setup ceiling swept the app container mid-boot.
    it("a setup's first lease is its whole ceiling: nothing renews it while it builds", () => {
        expect(LEASE_TTL_MINUTES.setup).toBe(HARD_EXPIRY_MINUTES.setup);
    });

    it.each(consumers)('%s: the lease never outlives the ceiling', (c) => {
        expect(LEASE_TTL_MINUTES[c]).toBeLessThanOrEqual(HARD_EXPIRY_MINUTES[c]);
    });

    it('a setup waits for its build until a minute before its ceiling', () => {
        expect(READY_TIMEOUT_MINUTES.setup).toBe(HARD_EXPIRY_MINUTES.setup - 1);
    });

    // dev 2026-11-28: a cold template seed built for 39.5 min, then compose up and seeds; a 44 min wait ended it every time.
    it('a setup waits long enough for a cold seed of a heavy repository, and its machines live inside a agent37 host', () => {
        expect(READY_TIMEOUT_MINUTES.setup).toBeGreaterThanOrEqual(60);
        expect(HARD_EXPIRY_MINUTES.setup).toBeLessThan(120);
    });

    // docs/runtime/e2e-suites.md 12.1: the PR build keeps its 45 min boot budget and the suite's timers start after it:
    // 60 min for the whole suite run, so the machines live 45 + 60 min, inside a agent37 host's 120 min.
    it('a suite claim waits for the PR build as long as a setup does, and lives for that build plus the suite run total', () => {
        expect(READY_TIMEOUT_MINUTES.suite).toBe(45);
        expect(HARD_EXPIRY_MINUTES.suite).toBe(45 + 60);
        expect(HARD_EXPIRY_MINUTES.suite).toBeLessThan(120);
        // Renewed like a Run's: the first lease is a Run's, never past the ceiling.
        expect(LEASE_TTL_MINUTES.suite).toBe(LEASE_TTL_MINUTES.runtime);
    });
});

// A cell before a raised ceiling nacks ceiling_exceeded, and a self-hosted fleet upgrades hub and cells in any order, so a
// raised ceiling travels behind a hello feature. RELEASED_CELL_CEILINGS is what the last released cell enforces: edit it
// on purpose when a cell release carries a raised ceiling (docs/runtime/knobs.md, "Raising a ceiling").
describe('a raised claim ceiling is gated', () => {
    const consumers = Object.keys(HARD_EXPIRY_MINUTES) as Array<keyof typeof HARD_EXPIRY_MINUTES>;

    it.each(consumers)('%s: a ceiling above the released cell comes with a gate for an older cell', (c) => {
        expect(Object.keys(RELEASED_CELL_CEILINGS).sort()).toEqual([...consumers].sort());
        if (HARD_EXPIRY_MINUTES[c] <= RELEASED_CELL_CEILINGS[c]) return;
        const gate = CLAIM_CEILING_FEATURE_GATES[c];
        expect(gate).toBeDefined();
        expect(gate!.olderCellMinutes).toBeLessThanOrEqual(RELEASED_CELL_CEILINGS[c]);
    });

    it('every gate names a hello feature, and the fallback is what the released cell gives a consumer it does not know', () => {
        for (const gate of Object.values(CLAIM_CEILING_FEATURE_GATES)) expect(CELL_FEATURES).toContain(gate!.feature);
        expect(CLAIM_CEILING_FALLBACK_MINUTES).toBe(45);
    });

    it('fails on a raised ceiling without a gate (the guard itself)', () => {
        const raised = { ...HARD_EXPIRY_MINUTES, mcp: RELEASED_CELL_CEILINGS.mcp + 30 };
        const ungated = consumers.filter((c) => raised[c] > RELEASED_CELL_CEILINGS[c] && !CLAIM_CEILING_FEATURE_GATES[c]);
        expect(ungated).toEqual(['mcp']);
    });
});

describe('setupBootMsOf', () => {
    it('is the latest done boot step, and nothing without one', () => {
        expect(setupBootMsOf([{ name: 'boot', state: 'failed', durationMs: 5 }, { name: 'boot', state: 'done', durationMs: 878_000 }, { name: 'ready', state: 'done', durationMs: 9 }])).toBe(878_000);
        expect(setupBootMsOf([{ name: 'boot', state: 'failed', durationMs: 5 }])).toBeUndefined();
        expect(setupBootMsOf(undefined)).toBeUndefined();
    });

    it('leaves out the time the boot waited for a machine (QA: 27 min of a 28 min boot were the queue)', () => {
        // The boot step runs from before the acquire, so its duration holds the wait for room; a Run's boot wait is not.
        expect(setupBootMsOf([{ name: 'boot', state: 'done', durationMs: 1_642_000, capacityWaitMs: 1_630_763 }])).toBe(11_237);
        expect(setupBootMsOf([{ name: 'boot', state: 'done', durationMs: 90_000, capacityWaitMs: 0 }])).toBe(90_000);
        // A wait recorded as long as the whole step leaves no boot time to measure.
        expect(setupBootMsOf([{ name: 'boot', state: 'done', durationMs: 60_000, capacityWaitMs: 60_000 }])).toBeUndefined();
    });
});
