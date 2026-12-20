import { EnvironmentConfigurationUseCase } from '../application/use-cases/environment-configuration.use-case';

const account = (role: string, method: string) => ({ id: role, version: 1, updatedAt: '2026-01-01', updatedBy: 'u', role, method, email: 'a@example.test', loginUrl: '/login', secretRef: 'r', secretVersion: 1 });

function useCase(states: Record<string, unknown> | 'throws') {
    const uc = Object.create(EnvironmentConfigurationUseCase.prototype) as any;
    uc.authorize = async () => ({ submittedRecipe: { content: '' } });
    uc.store = { list: async () => ({ variables: [], accounts: [account('admin', 'email_password'), account('viewer', 'email_password'), account('svc', 'header_token')] }) };
    uc.setups = { get: async () => undefined };
    uc.shared = { list: async () => [] };
    uc.logins = { states: async () => { if (states === 'throws') throw new Error('db down'); return states; } };
    return uc as EnvironmentConfigurationUseCase;
}
const caller = { organizationId: 'o', environmentId: 'e', credentials: true } as never;

describe('environment configuration view: learned login state', () => {
    it('shows learned (with the date), failed (closed code and step) and not_learned on email_password accounts only', async () => {
        const view = await useCase({
            admin: { state: 'learned', at: '2026-12-01T00:00:00.000Z' },
            viewer: { state: 'failed', code: 'not_signed_in', step: 3 },
        }).view(caller);
        const by = Object.fromEntries(view.accounts.map((a) => [a.role, a]));
        expect(by.admin.login).toEqual({ state: 'learned', at: '2026-12-01T00:00:00.000Z' });
        expect(by.viewer.login).toEqual({ state: 'failed', code: 'not_signed_in', step: 3 });
        expect(by.svc.login).toBeUndefined();
    });
    it('shows not_learned when the read answered with no row', async () => {
        const view = await useCase({}).view(caller);
        expect(view.accounts.find((a) => a.role === 'admin')!.login).toEqual({ state: 'not_learned' });
    });
    it('shows unavailable, never not_learned, when the read fails or has no reader (and no error on the screen)', async () => {
        const noReader = useCase({}) as any;
        noReader.logins = undefined;
        for (const uc of [useCase('throws'), noReader as EnvironmentConfigurationUseCase]) {
            const view = await uc.view(caller);
            const by = Object.fromEntries(view.accounts.map((a) => [a.role, a]));
            expect(by.admin.login).toEqual({ state: 'unavailable' });
            expect(by.viewer.login).toEqual({ state: 'unavailable' });
            expect(by.svc.login).toBeUndefined();
        }
    });
});
