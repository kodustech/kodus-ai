import { randomUUID } from 'crypto';

import { Pool } from 'pg';

import { ensureRuntimeSchema } from '../../shared/persistence/runtime-schema';
import { isolatedDatabase } from '../../testing/isolated-database';
import { PgHubStore } from '../hub-store';
import { PgClaimTokenAccessors } from './pg-claim-token-accessors';

// Opt-in: runs against RUNTIME_IT_DATABASE_URL, skipped without it.
const database = isolatedDatabase(process.env.RUNTIME_IT_DATABASE_URL ?? '', 'claim_token_accessors');
const url = database.url;
const skip = !url || process.env.SKIP_INTEGRATION === 'true';

(skip ? describe.skip : describe)('claim token accessors kept with the claim (integration, real Postgres)', () => {
    let pool: Pool;
    let hub: PgHubStore;
    let store: PgClaimTokenAccessors;
    const org = `it-org-${randomUUID()}`;
    const claim = async (claimId: string) =>
        hub.insertClaim({
            claimId, cellId: 'cell-a', orgId: org, side: 'base', state: 'pending', consumer: 'runtime',
            leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(), hardExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        });

    beforeAll(async () => {
        await database.create();
        pool = new Pool({ connectionString: url, max: 2 });
        await ensureRuntimeSchema(pool);
        hub = new PgHubStore(pool);
        store = new PgClaimTokenAccessors(pool);
    });
    afterAll(async () => {
        await pool?.end();
        await database.drop();
    });

    it('another replica finds the accessors of a claim, and a restart finds those of claims that ended or are gone', async () => {
        const now = new Date();
        const later = new Date(now.getTime() + 3_600_000);
        await claim('live');
        await claim('ended');
        await store.add({ claimId: 'live', organizationId: org, accessor: 'acc-live', expiresAt: later });
        await store.add({ claimId: 'live', organizationId: org, accessor: 'acc-live', expiresAt: later });
        await store.add({ claimId: 'ended', organizationId: org, accessor: 'acc-ended', expiresAt: later });
        await store.add({ claimId: 'never-recorded', organizationId: org, accessor: 'acc-orphan', expiresAt: later });
        await store.add({ claimId: 'live', organizationId: org, accessor: 'acc-expired', expiresAt: new Date(now.getTime() - 1_000) });
        expect(await store.ofClaim('live')).toEqual(expect.arrayContaining(['acc-live', 'acc-expired']));
        expect(await store.ofClaim('live')).toHaveLength(2);

        expect(await hub.transitionClaim('ended', ['pending'], 'released', { reason: 'released' } as never)).toBe(true);
        const ended = await store.ended(now, 100);
        expect(ended.map((r) => [r.claimId, r.accessor, r.expired]).sort()).toEqual([
            ['ended', 'acc-ended', false],
            ['live', 'acc-expired', true],
            ['never-recorded', 'acc-orphan', false],
        ]);
        await store.remove('ended', ['acc-ended']);
        await store.remove('live', ['acc-live', 'acc-expired']);
        expect(await store.ofClaim('live')).toEqual([]);
        expect(await store.ofClaim('ended')).toEqual([]);
    });

    it('a mint re-reads whether its claim is still live: pending is, released or gone is not', async () => {
        const live = `it-live-${randomUUID()}`;
        await claim(live);
        expect(await store.claimLive(live)).toBe(true);
        expect(await hub.transitionClaim(live, ['pending'], 'released', { reason: 'released' } as never)).toBe(true);
        expect(await store.claimLive(live)).toBe(false);
        expect(await store.claimLive(`it-missing-${randomUUID()}`)).toBe(false);
    });
});
