import { ForbiddenException, NotFoundException } from '@nestjs/common';

import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';

import { RetryEnvironmentTemplateUseCase } from '../application/use-cases/retry-environment-template.use-case';
import { FakeOutbox, NOW, ORG, OTHER_ORG, REPO, TEAM, clock, realAuthorization, user } from './fixtures';

jest.mock('@libs/core/log/logger', () => ({ createLogger: () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }) }));

const env = { environmentId: 'env-1', organizationId: ORG, teamId: TEAM, repositoryId: REPO, repositoryName: 'acme/shop', state: 'active', createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() };

function world() {
    const outbox = new FakeOutbox();
    const environments = { get: async (o: string, e: string) => (o === env.organizationId && e === env.environmentId ? env : null) };
    const useCase = new RetryEnvironmentTemplateUseCase(environments as any, realAuthorization() as any, outbox as any, clock);
    return { useCase, outbox };
}
const retries = (o: FakeOutbox) => o.rows.filter((r) => r.payload.event_name === 'runtime.environment.template_retry_requested').map((r) => r.payload.payload);

describe('when an org admin tries a stopped environment template again', () => {
    it('sends one template_retry_requested for that org and environment', async () => {
        const w = world();
        const admin = user(Role.OWNER);
        expect(await w.useCase.execute({ user: admin, environmentId: 'env-1' })).toEqual({ environmentId: 'env-1', requestedAt: NOW.toISOString() });
        expect(retries(w.outbox)).toEqual([expect.objectContaining({ environmentId: 'env-1', organizationId: ORG, requestedBy: expect.objectContaining({ userId: admin.uuid }) })]);
    });

    it("never touches another org's environment: it is a 404 and sends nothing", async () => {
        const w = world();
        await expect(w.useCase.execute({ user: user(Role.OWNER, { org: OTHER_ORG }), environmentId: 'env-1' })).rejects.toBeInstanceOf(NotFoundException);
        await expect(w.useCase.execute({ user: user(Role.OWNER), environmentId: 'env-gone' })).rejects.toBeInstanceOf(NotFoundException);
        expect(w.outbox.rows).toEqual([]);
    });

    it('refuses a contributor, who may not change settings', async () => {
        const w = world();
        await expect(w.useCase.execute({ user: user(Role.CONTRIBUTOR), environmentId: 'env-1' })).rejects.toBeInstanceOf(ForbiddenException);
        expect(w.outbox.rows).toEqual([]);
    });
});
