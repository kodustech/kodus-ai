import {
    ActionType,
    ConfigLevel,
} from '@libs/core/infrastructure/config/types/general/codeReviewSettingsLog.type';

import {
    IntegrationLogHandler,
    IntegrationLogParams,
} from './integrationLog.handler';

describe('IntegrationLogHandler', () => {
    const build = () => {
        const unifiedLogHandler = {
            logAction: jest.fn(),
            saveLogEntry: jest.fn(),
        };
        return {
            handler: new IntegrationLogHandler(unifiedLogHandler as any),
            unifiedLogHandler,
        };
    };

    const base = (
        overrides: Partial<IntegrationLogParams> = {},
    ): IntegrationLogParams => ({
        organizationAndTeamData: {
            organizationId: 'org-1',
            teamId: 'team-1',
        },
        userInfo: {
            userId: 'user-1',
            userEmail: 'owner@example.test',
        },
        actionType: ActionType.EDIT,
        integration: {
            platform: 'GITHUB',
            integrationCategory: 'CODE_MANAGEMENT',
            name: 'Clients',
            authIntegration: { authDetails: { org: 'acme' } },
        },
        ...overrides,
    });

    it('logs a rename with the previous and current names', async () => {
        const { handler, unifiedLogHandler } = build();

        await handler.logIntegrationAction(
            base({
                changes: {
                    name: { previous: 'Support', current: 'Clients' },
                },
            }),
        );

        expect(unifiedLogHandler.saveLogEntry).toHaveBeenCalledWith(
            expect.objectContaining({
                actionType: ActionType.EDIT,
                configLevel: ConfigLevel.GLOBAL,
                changedData: [
                    {
                        actionDescription: 'Integration Renamed',
                        previousValue: { name: 'Support' },
                        currentValue: { name: 'Clients' },
                        description:
                            'User owner@example.test renamed Git connection "Support" to "Clients"',
                    },
                ],
            }),
        );
        expect(unifiedLogHandler.logAction).not.toHaveBeenCalled();
    });

    it('logs a reviews toggle on the named connection', async () => {
        const { handler, unifiedLogHandler } = build();

        await handler.logIntegrationAction(
            base({
                changes: {
                    reviewEnabled: { previous: true, current: false },
                },
            }),
        );

        expect(unifiedLogHandler.saveLogEntry).toHaveBeenCalledWith(
            expect.objectContaining({
                changedData: [
                    expect.objectContaining({
                        actionDescription: 'Integration Reviews Updated',
                        previousValue: { reviewEnabled: true },
                        currentValue: { reviewEnabled: false },
                        description:
                            'User owner@example.test disabled reviews for Git connection "Clients"',
                    }),
                ],
            }),
        );
    });

    it('logs who gained and lost access to the connection', async () => {
        const { handler, unifiedLogHandler } = build();

        await handler.logIntegrationAction(
            base({
                changes: {
                    access: {
                        previous: ['u1', 'u2'],
                        current: ['u2', 'u3'],
                    },
                },
            }),
        );

        expect(unifiedLogHandler.saveLogEntry).toHaveBeenCalledWith(
            expect.objectContaining({
                changedData: [
                    {
                        actionDescription: 'Integration Access Updated',
                        previousValue: { userIds: ['u1', 'u2'] },
                        currentValue: { userIds: ['u2', 'u3'] },
                        description:
                            'User owner@example.test granted access to 1 member and revoked access from 1 member for Git connection "Clients"',
                    },
                ],
            }),
        );
    });

    it('logs a credential update against the named connection', async () => {
        const { handler, unifiedLogHandler } = build();

        await handler.logIntegrationAction(
            base({ changes: { credentials: true } }),
        );

        expect(unifiedLogHandler.saveLogEntry).toHaveBeenCalledWith(
            expect.objectContaining({
                changedData: [
                    expect.objectContaining({
                        actionDescription: 'Integration Credentials Updated',
                        description:
                            'User owner@example.test updated the credentials of Git connection "Clients"',
                    }),
                ],
            }),
        );
    });

    it('names the connection in the entity name of a creation', async () => {
        const { handler, unifiedLogHandler } = build();

        await handler.logIntegrationAction(
            base({ actionType: ActionType.CREATE }),
        );

        expect(unifiedLogHandler.logAction).toHaveBeenCalledWith(
            expect.objectContaining({
                entityName: 'GitHub (acme) - Clients',
                newData: expect.objectContaining({ name: 'Clients' }),
            }),
        );
    });
});
