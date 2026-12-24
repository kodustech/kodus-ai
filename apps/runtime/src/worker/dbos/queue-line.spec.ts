import { type QueueLineEntry, queueWaits, releasableRuns } from './queue-line';

// DBOS takes a partitioned queue's heads in a random order of partitions on every poll, so under a full
// global limit a freed slot went to any org: in a burst the oldest Runs could wait the longest and end
// "Kody had no capacity". The line releases held Runs oldest first, within the same limits.
describe('releasableRuns: who leaves the line when a slot frees', () => {
    const now = 1_000_000_000;
    const HOLD = 2 * 60 * 60_000;
    const held = (workflowID: string, organizationId: string, createdAt: number): QueueLineEntry => ({ workflowID, organizationId, createdAt, status: 'DELAYED', delayUntilEpochMS: createdAt + HOLD });
    const running = (workflowID: string, organizationId: string): QueueLineEntry => ({ workflowID, organizationId, createdAt: now - 60_000, status: 'PENDING' });
    const limits = { global: 3, perOrg: 2 };

    it('releases the oldest held Runs first, across orgs, up to the free global slots', () => {
        const entries = [held('c', 'org-c', now - 10_000), held('a', 'org-a', now - 30_000), held('b', 'org-b', now - 20_000), running('r1', 'org-z')];
        expect(releasableRuns(entries, limits, now)).toEqual(['a', 'b']);
    });

    it('skips a Run whose org is at its cap and gives the slot to the next oldest of another org', () => {
        const entries = [running('r1', 'org-a'), running('r2', 'org-a'), held('a3', 'org-a', now - 50_000), held('b1', 'org-b', now - 10_000)];
        expect(releasableRuns(entries, { global: 10, perOrg: 2 }, now)).toEqual(['b1']);
    });

    it('counts a Run it released and DBOS has not started yet as holding its slot', () => {
        const releasedNotPromoted: QueueLineEntry = { workflowID: 'x', organizationId: 'org-a', createdAt: now - 40_000, status: 'DELAYED', delayUntilEpochMS: now - 1 };
        const enqueued: QueueLineEntry = { workflowID: 'y', organizationId: 'org-b', createdAt: now - 40_000, status: 'ENQUEUED' };
        const entries = [releasedNotPromoted, enqueued, running('r', 'org-c'), held('z', 'org-d', now - 5_000)];
        expect(releasableRuns(entries, limits, now)).toEqual([]);
        expect(releasableRuns(entries, { global: 4, perOrg: 1 }, now)).toEqual(['z']);
    });

    it('never releases past the per-org cap within one pass', () => {
        const entries = [held('a1', 'org-a', now - 30_000), held('a2', 'org-a', now - 20_000), held('a3', 'org-a', now - 10_000)];
        expect(releasableRuns(entries, { global: 10, perOrg: 2 }, now)).toEqual(['a1', 'a2']);
    });

    it('breaks a tie of enqueue time by workflow id, so every replica picks the same Runs', () => {
        const entries = [held('b', 'org-b', now - 10_000), held('a', 'org-a', now - 10_000)];
        expect(releasableRuns(entries, { global: 1, perOrg: 2 }, now)).toEqual(['a']);
    });

    it('a Run with no org key still counts against the global limit, under its own key', () => {
        const entries = [{ workflowID: 'n', createdAt: now - 10_000, status: 'DELAYED', delayUntilEpochMS: now + HOLD } as QueueLineEntry];
        expect(releasableRuns(entries, { global: 1, perOrg: 1 }, now)).toEqual(['n']);
    });
});

// The Run page says why a queued Run waits: a bare "Queued" left the reader guessing while the org's limit held it.
describe('queueWaits: why a Run the pass left in the line still waits', () => {
    const now = 1_000_000_000;
    const HOLD = 2 * 60 * 60_000;
    const held = (workflowID: string, organizationId: string, createdAt: number): QueueLineEntry => ({ workflowID, organizationId, createdAt, status: 'DELAYED', delayUntilEpochMS: createdAt + HOLD });
    const running = (workflowID: string, organizationId: string): QueueLineEntry => ({ workflowID, organizationId, createdAt: now - 60_000, status: 'PENDING' });

    it("names the org's limit and how many of its Runs hold it, when the org is at its cap", () => {
        const entries = [running('r1', 'org-a'), running('r2', 'org-a'), held('a3', 'org-a', now - 50_000), held('b1', 'org-b', now - 10_000)];
        const limits = { global: 10, perOrg: 2 };
        const released = releasableRuns(entries, limits, now);
        expect(released).toEqual(['b1']);
        expect(Object.fromEntries(queueWaits(entries, limits, now, released))).toEqual({ a3: { limit: 'organization', running: 2, max: 2 } });
    });

    it('counts the Runs this pass released against their org', () => {
        const entries = [held('a1', 'org-a', now - 30_000), held('a2', 'org-a', now - 20_000), held('a3', 'org-a', now - 10_000)];
        const limits = { global: 10, perOrg: 2 };
        const released = releasableRuns(entries, limits, now);
        expect(Object.fromEntries(queueWaits(entries, limits, now, released))).toEqual({ a3: { limit: 'organization', running: 2, max: 2 } });
    });

    it('names the global limit, with no count of other orgs, when the org has room', () => {
        const entries = [running('r1', 'org-z'), running('r2', 'org-y'), held('a1', 'org-a', now - 10_000)];
        const limits = { global: 2, perOrg: 2 };
        expect(Object.fromEntries(queueWaits(entries, limits, now, releasableRuns(entries, limits, now)))).toEqual({ a1: { limit: 'global', max: 2 } });
    });
});

