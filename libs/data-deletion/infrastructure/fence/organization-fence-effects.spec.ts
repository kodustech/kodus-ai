import { OrganizationFenceEffects } from './organization-fence-effects';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
    }),
}));

function make() {
    const schedules = { updateMany: jest.fn().mockResolvedValue({}) };
    const connection = { collection: jest.fn(() => schedules) };
    const email = {
        sendOrganizationDeletionStarted: jest.fn().mockResolvedValue({}),
        sendOrganizationDeleted: jest.fn().mockResolvedValue({}),
    };
    const effects = new OrganizationFenceEffects(
        connection as any,
        email as any,
    );
    return { effects, schedules, connection, email };
}

const input = {
    deletionId: 'del-1',
    organizationId: 'org-1',
    organizationName: 'Example',
    requesterEmail: 'owner@example.com',
    memberEmails: ['a@example.com', 'b@example.com'],
};

describe('OrganizationFenceEffects', () => {
    it("pauses the organization's scheduled scans", async () => {
        const { effects, schedules, connection } = make();
        await effects.afterFence(input);

        expect(connection.collection).toHaveBeenCalledWith(
            'security_scan_schedules',
        );
        expect(schedules.updateMany).toHaveBeenCalledWith(
            { organizationId: 'org-1' },
            { $set: { enabled: false } },
        );
    });

    it('emails the requester and every other member', async () => {
        const { effects, email } = make();
        await effects.afterFence(input);

        expect(email.sendOrganizationDeletionStarted).toHaveBeenCalledWith(
            'owner@example.com',
            'Example',
            'del-1',
        );
        expect(email.sendOrganizationDeleted.mock.calls).toEqual([
            ['a@example.com', 'Example', 'del-1'],
            ['b@example.com', 'Example', 'del-1'],
        ]);
    });

    it('still emails when pausing scans fails, then reports the failure', async () => {
        const { effects, schedules, email } = make();
        schedules.updateMany.mockRejectedValue(new Error('mongo down'));

        await expect(effects.afterFence(input)).rejects.toThrow('mongo down');
        expect(email.sendOrganizationDeletionStarted).toHaveBeenCalled();
    });
});
