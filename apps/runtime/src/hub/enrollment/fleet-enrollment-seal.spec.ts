import { InMemoryHubStore } from '../testing';
import { FleetEnrollment } from './fleet-enrollment';

// Who may be sealed (docs/runtime/host-providers.md §8.2 and §8.2.4): the cell of a template's setup host, and the cell of an
// environment's own setup host that the template build adopted. Never a Run's or a suite shard's.

function setup(boundKey: string | null) {
    const store = new InMemoryHubStore();
    store.cells.set('cell-1', { cellId: 'cell-1', organizationId: null, owner: 'kodus', topology: 'fleet', status: 'connected', certificateSerial: 'ab', certificateExpiresAt: new Date(0).toISOString(), poolId: 'pool', hostId: 'host-1', boundKey });
    const asked: string[] = [];
    const connections = {
        get: () => ({}) as never,
        request: async (cellId: string, type: string) => {
            asked.push(`${cellId}:${type}`);
            return { type: 'ack', body: { bakeImagesKept: 2, bakeImagesWanted: 2 } } as never;
        },
    };
    return { fleet: new FleetEnrollment(store, {} as never, () => undefined, connections), asked };
}

describe('sealing a fleet host', () => {
    it.each(['template:org-a/env-1', 'setup:org-a/0123456789abcdef0123456789abcdef'])('asks the cell bound to %s to seal itself and returns what its ack says', async (key) => {
        const { fleet, asked } = setup(key);
        expect(await fleet.seal('host-1', 'fleet')).toEqual({ ok: true, cellId: 'cell-1', bakeImagesKept: 2, bakeImagesWanted: 2 });
        expect(asked).toEqual(['cell-1:cell.seal']);
    });

    it.each(['run:org-a/r-1', 'run:org-a/r-1/pr', 'suite:org-a/sr-1/0', 'warm:org-a/env-1/0123456789ab', null])("never asks the cell bound to %s: a Run's or a shard's host is not a template's", async (key) => {
        const { fleet, asked } = setup(key);
        expect(await fleet.seal('host-1', 'fleet')).toEqual({ ok: false, reason: 'not_template' });
        expect(asked).toEqual([]);
    });
});
