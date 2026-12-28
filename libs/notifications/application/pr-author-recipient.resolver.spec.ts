import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { IUsersService } from '@libs/identity/domain/user/contracts/user.service.contract';

import { PrAuthorRecipientResolver } from './pr-author-recipient.resolver';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
    }),
}));

describe('PrAuthorRecipientResolver', () => {
    let usersService: jest.Mocked<Pick<IUsersService, 'find'>>;
    let resolver: PrAuthorRecipientResolver;

    beforeEach(() => {
        usersService = { find: jest.fn() };
        resolver = new PrAuthorRecipientResolver(
            usersService as unknown as IUsersService,
        );
    });

    it('returns null when the author has no email', async () => {
        await expect(
            resolver.resolve({ login: 'alex', email: null }, 'org-1'),
        ).resolves.toBeNull();
        expect(usersService.find).not.toHaveBeenCalled();
    });

    it('returns null and skips the lookup when the author is a bot', async () => {
        await expect(
            resolver.resolve(
                { login: 'dependabot[bot]', email: 'bot@example.com' },
                'org-1',
            ),
        ).resolves.toBeNull();
        expect(usersService.find).not.toHaveBeenCalled();
    });

    it('returns null when no active user matches the email in the org', async () => {
        usersService.find.mockResolvedValueOnce([] as any);

        const result = await resolver.resolve(
            { login: 'alex', email: 'alex@external.com' },
            'org-1',
        );

        expect(result).toBeNull();
        expect(usersService.find).toHaveBeenCalledWith(
            { email: 'alex@external.com', organization: { uuid: 'org-1' } },
            [STATUS.ACTIVE],
        );
    });

    it('returns a user-kind recipient when an active user matches', async () => {
        usersService.find.mockResolvedValueOnce([
            { uuid: 'user-99', email: 'alex@kodus.io' } as any,
        ]);

        const result = await resolver.resolve(
            { login: 'alex', email: 'alex@kodus.io' },
            'org-1',
        );

        expect(result).toEqual({ kind: 'user', userId: 'user-99' });
    });

    describe('with the Git accounts of members', () => {
        const memberWith = jest.fn();
        beforeEach(() => {
            memberWith.mockReset();
            resolver = new PrAuthorRecipientResolver(
                usersService as unknown as IUsersService,
                { memberWith },
            );
        });

        it('knows an author who shows no email', async () => {
            memberWith.mockResolvedValue('user-7');
            usersService.find.mockResolvedValue([{ uuid: 'user-7' } as any]);
            await expect(
                resolver.resolve({ id: 42, login: 'alex' }, 'org-1'),
            ).resolves.toEqual({ kind: 'user', userId: 'user-7' });
            expect(memberWith).toHaveBeenCalledWith('org-1', '42');
            expect(usersService.find).toHaveBeenCalledWith(
                { uuid: 'user-7', organization: { uuid: 'org-1' } },
                [STATUS.ACTIVE],
            );
        });

        it('falls back to the email when they cannot be read', async () => {
            memberWith.mockRejectedValue(new Error('down'));
            usersService.find.mockResolvedValue([{ uuid: 'user-9' } as any]);
            await expect(
                resolver.resolve({ id: 42, email: 'alex@kodus.io' }, 'org-1'),
            ).resolves.toEqual({ kind: 'user', userId: 'user-9' });
        });
    });
});
