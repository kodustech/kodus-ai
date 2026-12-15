import { JwtService } from '@nestjs/jwt';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';

import { ValidateCliKeyUseCase } from './validate-cli-key.use-case';

describe('ValidateCliKeyUseCase, dashboard sessions', () => {
    const secret = 'test-secret';
    const jwt = new JwtService();

    const build = (status: STATUS) => {
        const user = {
            uuid: 'user-1',
            email: 'dev@acme.dev',
            role: 'owner',
            status,
            organization: { uuid: 'org-1' },
        };
        const team = {
            uuid: 'team-1',
            name: 'Team',
            organization: { uuid: 'org-1', name: 'Acme' },
        };
        const useCase = new ValidateCliKeyUseCase(
            {} as any,
            {
                findById: jest.fn().mockResolvedValue(null),
                findFirstCreatedTeam: jest.fn().mockResolvedValue(team),
            } as any,
            { validateUser: jest.fn().mockResolvedValue(user) } as any,
            {} as any,
            jwt,
            { get: () => ({ secret }) } as any,
        );
        const token = jwt.sign(
            {
                sub: user.uuid,
                email: user.email,
                role: 'owner',
                status,
                organizationId: 'org-1',
            },
            { secret },
        );
        return { useCase, token };
    };

    it('accepts an active account', async () => {
        const { useCase, token } = build(STATUS.ACTIVE);

        const result = await useCase.execute({ authHeader: `Bearer ${token}` });

        expect(result.valid).toBe(true);
    });

    it.each([
        STATUS.PENDING,
        STATUS.PENDING_EMAIL,
        STATUS.INACTIVE,
        STATUS.REMOVED,
    ])('refuses a %s account', async (status) => {
        const { useCase, token } = build(status);

        const result = await useCase.execute({
            authHeader: `Bearer ${token}`,
        });

        expect(result.valid).toBe(false);
    });
});
