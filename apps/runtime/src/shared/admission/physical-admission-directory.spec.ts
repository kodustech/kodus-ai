import type { HostPoolReader } from '../persistence/host-pools';
import { hostFailureOfAdmission, type PhysicalAdmissionRequest } from './admission-contract';
import { PgPhysicalAdmissionDirectory } from './physical-admission-directory';

// Dev stack 2026-12-17: the fleet failed a Run side's demand `account_too_small`; on the durable admission path the
// refusal reached the worker as plain `unavailable` and the reason was lost. The real SQL is covered by
// physical-admission-sides.integration.spec.ts (opt-in); here the database answers are scripted.
describe('PgPhysicalAdmissionDirectory: a demand the fleet failed', () => {
    const org = 'org-1';
    const pools = {
        list: async () => [{ poolId: 'perrun-m', scope: 'kodus', provider: 'agent37', lifecycle: 'perRun', weight: 100, labels: {}, allowOrgs: [org], cordoned: false, scalable: true }],
    } as unknown as HostPoolReader;
    const side: PhysicalAdmissionRequest = {
        organizationId: org,
        kind: 'run',
        key: 'run-1',
        generation: 1,
        ticketOwnerToken: '00000000-0000-4000-8000-000000000001',
        executionId: 'run-1',
        deadlineAt: new Date(Date.now() + 120_000).toISOString(),
        members: [{ side: 'base', idempotencyKey: 'run-1:base:1' }],
    };

    it.each(['account_too_small', 'provider_refused'])('refuses the side for good with host:%s', async (failure) => {
        const db = {
            query: jest.fn(async (sql: string) => {
                if (/INSERT INTO runtime\.runtime_pool_demand/.test(sql)) return { rows: [{ failed_at: new Date(), failure }] };
                if (/SELECT count\(\*\) AS n FROM \(/.test(sql)) return { rows: [{ n: 0 }] };
                return { rows: [] };
            }),
        };
        const directory = new PgPhysicalAdmissionDirectory(db as never, { inTransaction: (fn) => fn(db as never), pools });
        const refused = await directory.reserve(side);
        expect(refused).toEqual({ status: 'refused', reason: `host:${failure}`, retryable: false });
        expect(hostFailureOfAdmission(refused.status === 'refused' ? refused.reason : undefined)).toBe(failure);
    });
});
