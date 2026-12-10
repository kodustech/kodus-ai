import type { EnvironmentSetupRecord } from '@libs/runtime/run';
import { servingBoot } from '@libs/runtime/run/environment-setup';
import { admittedSetup } from './environment-setup.store';

const ready = {
    key: 'active',
    configurationRevision: 'r1',
    organizationId: 'org',
    environmentId: 'env',
    state: 'active',
    imageId: 'old-image',
    steps: [],
} as unknown as EnvironmentSetupRecord;
it.each(['setting_up', 'blocked'] as const)(
    'keeps the successful recipe and image during a %s revision',
    async (state) => {
        const store = {
            get: async () => ({
                ...ready,
                key: 'new',
                configurationRevision: 'r2',
                imageId: 'new-image',
                state,
                serving: servingBoot(ready),
            }),
        };
        expect(await admittedSetup(store, 'env', 'org', 'active')).toMatchObject({
            key: 'active',
            configurationRevision: 'r1',
            imageId: 'old-image',
            state: 'active',
        });
        await expect(admittedSetup(store, 'env', 'other', 'active')).rejects.toThrow();
    },
);
it('resolves a previously admitted run after a later revision succeeds', async () => {
    const store = { get: async () => ({ ...ready, key: 'new' }), getRevision: jest.fn(async () => ready) };
    expect(await admittedSetup(store, 'env', 'org', 'active')).toBe(ready);
    expect(store.getRevision).toHaveBeenCalledWith('env', 'org', 'active');
});
