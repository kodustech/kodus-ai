import { SETUP_TURN_MAX_WAIT_MS, setupTurn, type SetupWorkflowLite } from './setup-turn';

const w = (id: string, createdAt: number, status: string): SetupWorkflowLite => ({ workflowID: `setup:env-1:${id}`, createdAt, status });
const me = w('b', 200, 'PENDING');

describe('setupTurn: one setup of an environment builds at a time, and the newest one wins', () => {
    it('waits while an earlier setup of the environment is running', () => {
        expect(setupTurn(me, [w('a', 100, 'PENDING')])).toBe('wait');
    });

    it('builds when the only other setups are earlier ones that ended or are still queued', () => {
        expect(setupTurn(me, [w('a', 100, 'SUCCESS'), w('0', 50, 'ERROR'), w('c', 150, 'ENQUEUED')])).toBe('go');
    });

    it('is superseded, and builds nothing, when a newer setup already runs: the older one would land last', () => {
        expect(setupTurn(w('a', 100, 'PENDING'), [w('b', 200, 'PENDING')])).toBe('superseded');
    });

    it('is superseded when a newer setup already ended', () => {
        expect(setupTurn(w('a', 100, 'PENDING'), [w('b', 200, 'SUCCESS')])).toBe('superseded');
    });

    it('queues a newer setup that is only waiting for its slot behind this one instead of superseding it', () => {
        expect(setupTurn(w('a', 100, 'PENDING'), [w('b', 200, 'ENQUEUED')])).toBe('go');
    });

    it('is not superseded by a newer setup that failed or was cancelled', () => {
        expect(setupTurn(w('a', 100, 'PENDING'), [w('b', 200, 'ERROR'), w('c', 300, 'CANCELLED')])).toBe('go');
    });

    it('waits for the earlier running setup first, even when a newer one runs too', () => {
        expect(setupTurn(w('b', 200, 'PENDING'), [w('a', 100, 'PENDING'), w('c', 300, 'PENDING')])).toBe('wait');
    });

    it('breaks a tie on the creation time by workflow id, and never counts itself or an admission rejection', () => {
        expect(setupTurn(w('b', 100, 'PENDING'), [w('a', 100, 'PENDING')])).toBe('wait');
        expect(setupTurn(w('a', 100, 'PENDING'), [w('a', 100, 'PENDING'), { ...w('z', 300, 'SUCCESS'), workflowID: 'setup:env-1:z:admission-rejected' }])).toBe('go');
    });
});

describe('setupTurn: a setup waits for an earlier one only so long', () => {
    it('stops waiting past SETUP_TURN_MAX_WAIT_MS from its own creation: the earlier one is stuck, this one ends', () => {
        expect(setupTurn(me, [w('a', 100, 'PENDING')], 200 + SETUP_TURN_MAX_WAIT_MS + 1)).toBe('expired');
        expect(setupTurn(me, [w('a', 100, 'PENDING')], 200 + SETUP_TURN_MAX_WAIT_MS)).toBe('wait');
        // Only a wait expires: a setup whose turn came, or that a newer one supersedes, is decided as before.
        expect(setupTurn(me, [w('a', 100, 'SUCCESS')], 200 + 10 * SETUP_TURN_MAX_WAIT_MS)).toBe('go');
    });

    it('waits as long as the product keeps a request on its way (SETUP_IN_FLIGHT_MAX_MS)', () => {
        expect(SETUP_TURN_MAX_WAIT_MS).toBe(3 * 60 * 60 * 1_000);
    });
});
