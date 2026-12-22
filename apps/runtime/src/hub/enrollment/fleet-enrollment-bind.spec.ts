import { InMemoryHubStore } from '../testing';
import { FleetEnrollment } from './fleet-enrollment';

// The rebind of a warm host's cell to one Run (docs/runtime/host-providers.md section 7.0.1).

const WARM = 'warm:org-a/env-1/0123456789ab';

function setup(boundKey: string | null = WARM, status: 'connected' | 'disconnected' = 'connected') {
    const store = new InMemoryHubStore();
    store.cells.set('cell-1', { cellId: 'cell-1', organizationId: null, owner: 'kodus', topology: 'fleet', status, certificateSerial: 'ab', certificateExpiresAt: new Date(0).toISOString(), poolId: 'pool', hostId: 'host-1', boundKey });
    const fleet = new FleetEnrollment(store, {} as never, () => undefined);
    return { store, fleet };
}

describe('binding a warm host to a Run', () => {
    it("moves the cell from its warm key to the Run's key, once", async () => {
        const { store, fleet } = setup();
        expect(await fleet.bind('host-1', WARM, 'run:org-a/r-1', 'fleet')).toEqual({ ok: true, cellId: 'cell-1' });
        expect(store.cells.get('cell-1')!.boundKey).toBe('run:org-a/r-1');
        // A second Run finds the cell no longer warm: a host serves one Run.
        expect(await fleet.bind('host-1', WARM, 'run:org-a/r-2', 'fleet')).toEqual({ ok: false, reason: 'not_warm' });
        expect(store.cells.get('cell-1')!.boundKey).toBe('run:org-a/r-1');
    });

    it("moves the cell to one side of a Run split across hosts", async () => {
        const { store, fleet } = setup();
        expect(await fleet.bind('host-1', WARM, 'run:org-a/r-1/pr', 'fleet')).toEqual({ ok: true, cellId: 'cell-1' });
        expect(store.cells.get('cell-1')!.boundKey).toBe('run:org-a/r-1/pr');
    });

    it("refuses another organization's Run, a cold base, and a key that is not warm", async () => {
        const { store, fleet } = setup();
        expect(await fleet.bind('host-1', WARM, 'run:org-b/r-1', 'fleet')).toEqual({ ok: false, reason: 'not_allowed' });
        expect(await fleet.bind('host-1', WARM, 'run:org-b/r-1/base', 'fleet')).toEqual({ ok: false, reason: 'not_allowed' });
        expect(await fleet.bind('host-1', WARM, 'run:org-a/r-1/cold', 'fleet')).toEqual({ ok: false, reason: 'not_allowed' });
        expect(await fleet.bind('host-1', 'template:org-a/env-1', 'run:org-a/r-1', 'fleet')).toEqual({ ok: false, reason: 'not_allowed' });
        expect(store.cells.get('cell-1')!.boundKey).toBe(WARM);
    });

    it('refuses a cell that is not connected, and a cell bound to another key', async () => {
        expect(await setup(WARM, 'disconnected').fleet.bind('host-1', WARM, 'run:org-a/r-1', 'fleet')).toEqual({ ok: false, reason: 'not_warm' });
        expect(await setup('run:org-a/r-0').fleet.bind('host-1', WARM, 'run:org-a/r-1', 'fleet')).toEqual({ ok: false, reason: 'not_warm' });
    });
});
