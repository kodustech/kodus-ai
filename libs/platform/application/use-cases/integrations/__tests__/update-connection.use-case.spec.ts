import { BadRequestException, NotFoundException } from '@nestjs/common';

import { ActionType } from '@libs/core/infrastructure/config/types/general/codeReviewSettingsLog.type';
import { AuditLogEvents } from '@libs/ee/codeReviewSettingsLog/events/audit-log.events';
import { UpdateConnectionUseCase } from '../update-connection.use-case';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));

const ORG = 'org-1';
const TEAM = 'team-1';

const build = (
    exists = true,
    connection: Record<string, any> = {
        uuid: 'conn-1',
        platform: 'GITHUB',
        integrationCategory: 'CODE_MANAGEMENT',
        name: 'Support',
        reviewEnabled: true,
        authIntegration: { authDetails: { org: 'acme' } },
    },
) => {
    const integrationService = {
        findOne: jest.fn().mockResolvedValue(exists ? connection : undefined),
        update: jest.fn().mockResolvedValue(undefined),
    };
    const eventEmitter = { emit: jest.fn() };
    const useCase = new UpdateConnectionUseCase(
        integrationService as any,
        eventEmitter as any,
        {
            user: {
                uuid: 'user-1',
                email: 'owner@example.test',
                organization: { uuid: ORG },
            },
        } as any,
    );
    return { useCase, integrationService, eventEmitter };
};

describe('UpdateConnectionUseCase', () => {
    it('renames a connection and turns its reviews off', async () => {
        const { useCase, integrationService } = build();

        await useCase.execute({
            teamId: TEAM,
            connectionId: 'conn-1',
            name: '  Clients  ',
            reviewEnabled: false,
        });

        expect(integrationService.update).toHaveBeenCalledWith(
            {
                uuid: 'conn-1',
                organization: { uuid: ORG },
                team: { uuid: TEAM },
            },
            { name: 'Clients', reviewEnabled: false },
        );
    });

    it('clears the name when given an empty one', async () => {
        const { useCase, integrationService } = build();

        await useCase.execute({
            teamId: TEAM,
            connectionId: 'conn-1',
            name: ' ',
        });

        expect(integrationService.update).toHaveBeenCalledWith(
            expect.anything(),
            { name: null },
        );
    });

    it('refuses a connection outside the caller’s organization or workspace', async () => {
        const { useCase, integrationService } = build(false);

        await expect(
            useCase.execute({
                teamId: TEAM,
                connectionId: 'elsewhere',
                reviewEnabled: true,
            }),
        ).rejects.toThrow(NotFoundException);
        expect(integrationService.update).not.toHaveBeenCalled();
    });

    it('refuses an update that changes nothing', async () => {
        const { useCase } = build();

        await expect(
            useCase.execute({ teamId: TEAM, connectionId: 'conn-1' }),
        ).rejects.toThrow(BadRequestException);
    });

    it('logs a rename against the connection it changed', async () => {
        const { useCase, eventEmitter } = build();

        await useCase.execute({
            teamId: TEAM,
            connectionId: 'conn-1',
            name: 'Clients',
        });

        expect(eventEmitter.emit).toHaveBeenCalledWith(
            AuditLogEvents.INTEGRATION,
            {
                organizationAndTeamData: {
                    organizationId: ORG,
                    teamId: TEAM,
                },
                userInfo: {
                    userId: 'user-1',
                    userEmail: 'owner@example.test',
                },
                integration: {
                    platform: 'GITHUB',
                    integrationCategory: 'CODE_MANAGEMENT',
                    name: 'Clients',
                    reviewEnabled: true,
                    authIntegration: { authDetails: { org: 'acme' } },
                },
                changes: {
                    name: { previous: 'Support', current: 'Clients' },
                },
                actionType: ActionType.EDIT,
            },
        );
    });

    it('logs a review toggle on the connection', async () => {
        const { useCase, eventEmitter } = build();

        await useCase.execute({
            teamId: TEAM,
            connectionId: 'conn-1',
            reviewEnabled: false,
        });

        expect(eventEmitter.emit).toHaveBeenCalledWith(
            AuditLogEvents.INTEGRATION,
            {
                organizationAndTeamData: {
                    organizationId: ORG,
                    teamId: TEAM,
                },
                userInfo: {
                    userId: 'user-1',
                    userEmail: 'owner@example.test',
                },
                integration: {
                    platform: 'GITHUB',
                    integrationCategory: 'CODE_MANAGEMENT',
                    name: 'Support',
                    reviewEnabled: false,
                    authIntegration: { authDetails: { org: 'acme' } },
                },
                changes: {
                    reviewEnabled: { previous: true, current: false },
                },
                actionType: ActionType.EDIT,
            },
        );
    });
});
