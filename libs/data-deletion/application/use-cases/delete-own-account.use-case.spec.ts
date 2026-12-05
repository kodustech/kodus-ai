import { AuditLogEvents } from '@libs/ee/codeReviewSettingsLog/events/audit-log.events';
import { deletionConflict } from '@libs/data-deletion/domain/deletion-conflict';

import { DeleteOwnAccountUseCase } from './delete-own-account.use-case';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
    }),
}));

const user = {
    uuid: 'user-1',
    email: 'Dev@Example.com',
    organization: { uuid: 'org-1' },
};

function make() {
    const eraseUser = { execute: jest.fn().mockResolvedValue(undefined) };
    const events = { emit: jest.fn() };
    const useCase = new DeleteOwnAccountUseCase(
        eraseUser as any,
        events as any,
    );
    return { useCase, eraseUser, events };
}

describe('DeleteOwnAccountUseCase', () => {
    it('erases the signed-in user when the typed email matches, ignoring case and spaces', async () => {
        const { useCase, eraseUser } = make();

        await useCase.execute(user, { confirmationEmail: ' dev@example.com ' });

        expect(eraseUser.execute).toHaveBeenCalledWith({
            userId: 'user-1',
            organizationId: 'org-1',
            reason: 'self',
        });
    });

    it('refuses a confirmation that does not match, and erases nothing', async () => {
        const { useCase, eraseUser } = make();

        await expect(
            useCase.execute(user, { confirmationEmail: 'other@example.com' }),
        ).rejects.toMatchObject({
            response: { code: 'CONFIRMATION_MISMATCH' },
        });
        expect(eraseUser.execute).not.toHaveBeenCalled();
    });

    it('records the deletion in the audit log by user id, without the email', async () => {
        const { useCase, events } = make();

        await useCase.execute(user, { confirmationEmail: 'dev@example.com' });

        expect(events.emit).toHaveBeenCalledWith(
            AuditLogEvents.USER_DELETE,
            expect.objectContaining({
                organizationAndTeamData: { organizationId: 'org-1' },
                deletedUserId: 'user-1',
            }),
        );
        expect(JSON.stringify(events.emit.mock.calls)).not.toMatch(
            /example\.com/i,
        );
    });

    it('passes a refusal through and records nothing', async () => {
        const { useCase, eraseUser, events } = make();
        eraseUser.execute.mockRejectedValue(deletionConflict('SOLE_OWNER'));

        await expect(
            useCase.execute(user, { confirmationEmail: 'dev@example.com' }),
        ).rejects.toMatchObject({ response: { code: 'SOLE_OWNER' } });
        expect(events.emit).not.toHaveBeenCalled();
    });
});
