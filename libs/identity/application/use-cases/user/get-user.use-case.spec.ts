import { NotFoundException } from '@nestjs/common';

jest.mock('@libs/ee/configs/environment', () => ({
    environment: { API_CLOUD_MODE: false },
}));
import { environment } from '@libs/ee/configs/environment';

import { GetUserUseCase } from './get-user.use-case';

describe('GetUserUseCase', () => {
    const ENV_KEYS = ['API_NOTIFICATION_EMAIL_PROVIDER', 'API_SMTP_HOST'];
    const savedEnv: Record<string, string | undefined> = {};

    beforeEach(() => {
        for (const key of ENV_KEYS) {
            savedEnv[key] = process.env[key];
            delete process.env[key];
        }
        process.env.API_NOTIFICATION_EMAIL_PROVIDER = 'smtp';
        (environment as { API_CLOUD_MODE: boolean }).API_CLOUD_MODE = false;
    });

    afterEach(() => {
        for (const key of ENV_KEYS) {
            if (savedEnv[key] === undefined) delete process.env[key];
            else process.env[key] = savedEnv[key];
        }
        (environment as { API_CLOUD_MODE: boolean }).API_CLOUD_MODE = false;
    });

    const makeSut = (userFound = true) => {
        const usersService = {
            count: jest.fn().mockResolvedValue(userFound ? 1 : 0),
            findOne: jest.fn().mockResolvedValue({
                toObject: () => ({
                    uuid: 'user-1',
                    email: 'owner@acme.io',
                    emailVerifiedAt: null,
                }),
            }),
        };
        const useCase = new GetUserUseCase(
            usersService as any,
            { user: { uuid: 'user-1' } } as any,
        );
        return { useCase };
    };

    it('returns emailVerificationRequired as false on self-hosted without email delivery', async () => {
        const { useCase } = makeSut();

        await expect(useCase.execute()).resolves.toMatchObject({
            uuid: 'user-1',
            email: 'owner@acme.io',
            emailVerifiedAt: null,
            emailVerificationRequired: false,
        });
    });

    it('returns emailVerificationRequired as true when email delivery is configured', async () => {
        process.env.API_SMTP_HOST = 'smtp.acme.io';
        const { useCase } = makeSut();

        await expect(useCase.execute()).resolves.toMatchObject({
            emailVerificationRequired: true,
        });
    });

    it('returns emailVerificationRequired as true in cloud mode', async () => {
        (environment as { API_CLOUD_MODE: boolean }).API_CLOUD_MODE = true;
        const { useCase } = makeSut();

        await expect(useCase.execute()).resolves.toMatchObject({
            emailVerificationRequired: true,
        });
    });

    it('throws NotFoundException when user does not exist', async () => {
        const { useCase } = makeSut(false);

        await expect(useCase.execute()).rejects.toBeInstanceOf(
            NotFoundException,
        );
    });
});
