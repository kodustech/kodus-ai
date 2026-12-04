import { ImageStoreConfigSchema } from '@libs/runtime/fleet/image-store';
import { FakeImageStoreProvider } from '@libs/runtime/fleet/testing';

import { configureDegrade } from '../../shared/observability/degrade';
import type { CellSession } from '../hub-store';
import { InMemoryImageStoreBook } from '../testing';
import { ImageStoreService } from './image-store.service';

// The image store only makes boots faster, so a failure never fails a claim: it is logged, counted as the
// imageStoreGrant('failed') metric and, since it must not stay invisible, as runtime.degraded{image_store_*}.

const SHA = 'a'.repeat(40);
const session: CellSession = { cellId: 'cell-s', replicaId: 'r', replicaUrl: 'http://r', owner: 'kodus', driver: 'docker-gvisor', features: ['imageStore'], poolId: 'agent37', boundKey: 'run:org/r1' };
const ask = { organizationId: 'org', environmentId: 'env', consumer: 'runtime', ref: { side: 'pr' as const, sha: SHA } };

class FailingProvider extends FakeImageStoreProvider {
    failGrant = true;
    failRevoke = false;
    async grant(...args: Parameters<FakeImageStoreProvider['grant']>) {
        if (this.failGrant) throw new Error('registry token endpoint refused');
        return super.grant(...args);
    }
    async revoke(claimId: string) {
        if (this.failRevoke) throw new Error('revoke refused');
        return super.revoke(claimId);
    }
}

const counted: Array<{ feature: string }> = [];
const grants: string[] = [];
beforeEach(() => {
    counted.length = 0;
    grants.length = 0;
    configureDegrade({ log: { write: () => undefined }, metrics: { recordDegraded: (feature) => void counted.push({ feature }), recordDegradeSinkFailed: () => undefined } });
});
afterEach(() => configureDegrade(undefined));

function setup() {
    const provider = new FailingProvider();
    const book = new InMemoryImageStoreBook();
    const service = new ImageStoreService({
        book,
        pools: { imageStoreOf: async () => ImageStoreConfigSchema.parse({ provider: 'fake' }) },
        providerFor: () => provider,
        claimState: async () => null,
        metrics: { imageStoreGrant: (o) => void grants.push(o), imageStorePrImage: () => undefined },
        log: () => undefined,
        now: () => new Date('2026-11-28T12:00:00.000Z'),
        waitMs: 1000,
    });
    return { provider, book, service };
}

describe('image store degrade', () => {
    it('a grant that fails counts image_store_grant, keeps the imageStoreGrant("failed") metric, and the claim builds as before', async () => {
        const { service } = setup();
        await expect(service.prepare(session, ask, { claimId: 'claim-1', cellId: 'cell-s' })).resolves.toBeUndefined();
        expect(counted).toEqual([{ feature: 'image_store_grant' }]);
        expect(grants).toEqual(['failed']);
    });

    it('a renewal that fails counts image_store_renew and keeps the failed metric', async () => {
        const { service, provider } = setup();
        provider.failGrant = false;
        await service.prepare(session, ask, { claimId: 'claim-1', cellId: 'cell-s' });
        grants.length = 0;
        provider.failGrant = true;
        await expect(service.renewal({ claimId: 'claim-1' }, session)).resolves.toBeUndefined();
        expect(counted).toEqual([{ feature: 'image_store_renew' }]);
        expect(grants).toEqual(['failed']);
    });

    it('a revoke that fails when the claim ends counts image_store_revoke', async () => {
        const { service, provider } = setup();
        provider.failGrant = false;
        await service.prepare(session, ask, { claimId: 'claim-1', cellId: 'cell-s' });
        provider.failRevoke = true;
        await expect(service.onClaimEnded('claim-1')).resolves.toBeUndefined();
        expect(counted).toEqual([{ feature: 'image_store_revoke' }]);
    });
});
