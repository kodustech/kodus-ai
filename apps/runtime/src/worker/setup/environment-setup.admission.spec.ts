import type { RuntimeEnvironmentSetupRequested } from '@libs/runtime/contracts/runtime-commands';
import type { EnvironmentRuntime } from '@libs/runtime/environment';

import { capacityBlocked } from '../env/hub-environment-runtime';
import type { LlmGateway } from '../agent/llm-gateway';
import { EnvironmentSetupService, strandedSetupBlockerOf } from './environment-setup.service';
import { SetupLearnLoop } from './learn-loop';
import { InMemoryEnvironmentSetupStore } from './testing';

const request: RuntimeEnvironmentSetupRequested = {
    environmentId: 'environment', organizationId: 'organization', teamId: 'team', repositoryId: 'repo', repositoryName: 'shop',
    key: 'setup-key', requestedAt: '2026-11-07T12:00:00Z', requestedBy: { userId: 'user' }, ref: { sha: 'a'.repeat(40), branch: 'main' },
};
const env = (): EnvironmentRuntime => ({ acquire: jest.fn(async () => capacityBlocked({ refused: 'no_capacity' })), probe: jest.fn(), exec: jest.fn(), reset: jest.fn(), release: jest.fn() });

describe('admitted setup execution', () => {
    afterEach(() => jest.restoreAllMocks());

    it('records a prestart admission blocker before dev ref overrides, recipe work or acquiring a claim', async () => {
        const environment = env();
        const envForSetup = jest.fn(() => environment);
        const service = new EnvironmentSetupService({ envForSetup }, new InMemoryEnvironmentSetupStore(), { devSha: 'b'.repeat(40), capacityWaitMs: 0 });
        const result = await (service.run as any)(request, undefined, undefined, { admissionBlocker: { kind: 'resources', signature: 'admission_deadline', message: 'Admission deadline reached' } });
        expect(result.state).toBe('blocked');
        expect(result.blockers).toEqual([expect.objectContaining({ signature: 'admission_deadline' })]);
        expect(result.steps.map((s: any) => s.name)).not.toContain('resolve_ref');
        expect(envForSetup).not.toHaveBeenCalled();
        expect(environment.acquire).not.toHaveBeenCalled();
    });

    it('does not sleep or retry a capacity refusal inside the shared execution queue', async () => {
        let now = Date.parse(request.requestedAt);
        const environment = env();
        const sleep = jest.fn(async (ms: number) => { now += ms; });
        const llm: LlmGateway = { complete: jest.fn() };
        const service = new EnvironmentSetupService({ envForSetup: () => environment }, new InMemoryEnvironmentSetupStore(), { now: () => new Date(now), sleep, capacityWaitMs: 1000, learn: { llm } });
        const learnLoop = jest.spyOn(SetupLearnLoop.prototype, 'run');
        const result = await (service.run as any)(request, undefined, undefined, { noCapacityWait: true });
        expect(result.state).toBe('blocked');
        expect(environment.acquire).toHaveBeenCalledTimes(1);
        expect(sleep).not.toHaveBeenCalled();
        expect(learnLoop).not.toHaveBeenCalled();
    });

    it('a setup that waited past its limit for an earlier one still running ends blocked without replacing its record', async () => {
        // run-engine.service.ts executeSetupWorkflow on `expired`: the earlier setup runs, the waiter's turn timed out.
        const store = new InMemoryEnvironmentSetupStore();
        const earlier = {
            environmentId: request.environmentId, organizationId: request.organizationId, repositoryId: request.repositoryId, key: 'setup-earlier',
            state: 'setting_up' as const, steps: [], blockers: [], requestedAt: '2026-11-07T09:00:00.000Z', updatedAt: '2026-11-07T12:00:00.000Z',
        };
        await store.save(earlier);
        const environment = env();
        const service = new EnvironmentSetupService({ envForSetup: () => environment }, store, { capacityWaitMs: 0 });
        const result = await service.run(request, undefined, undefined, { admissionBlocker: strandedSetupBlockerOf('turn_timeout'), yieldTo: ['setup-earlier'] });
        expect(result.state).toBe('blocked');
        expect(result.blockers.map((b) => b.signature)).toEqual(['setup:turn_timeout']);
        expect(environment.acquire).not.toHaveBeenCalled();
        expect(await store.get(request.environmentId)).toMatchObject({ key: 'setup-earlier', state: 'setting_up' });

        // The earlier setup ends active later: its record lands (an older request, but nothing newer replaced it).
        await store.save({ ...earlier, state: 'active', updatedAt: '2026-11-07T13:00:00.000Z' });
        expect(await store.get(request.environmentId)).toMatchObject({ key: 'setup-earlier', state: 'active' });
    });
});
