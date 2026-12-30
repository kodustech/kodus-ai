import { NotFoundException } from '@nestjs/common';

import { ActionType } from '@libs/core/infrastructure/config/types/general/codeReviewSettingsLog.type';
import { AuditLogEvents } from '@libs/ee/codeReviewSettingsLog/events/audit-log.events';
import { ConnectionAccessUseCase } from './connection-access.use-case';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));

const ORG = 'org-1';
const TEAM = 'team-1';

const build = (opts: { inWorkspace?: boolean; granted?: string[] } = {}) => {
    const service = {
        connectionInWorkspace: jest
            .fn()
            .mockResolvedValue(opts.inWorkspace ?? true),
        connectionAuditInfo: jest.fn().mockResolvedValue({
            platform: 'GITHUB',
            integrationCategory: 'CODE_MANAGEMENT',
            name: 'Clients',
            authIntegration: { authDetails: { org: 'acme' } },
        }),
        membersOfOrganization: jest.fn(async (_org: string, ids: string[]) =>
            ids.filter((id) => id !== 'stranger'),
        ),
        listGrants: jest.fn().mockResolvedValue(opts.granted ?? []),
        replaceGrants: jest.fn(async (_id: string, ids: string[]) => ({
            granted: ids.filter((id) => !(opts.granted ?? []).includes(id)),
            revoked: (opts.granted ?? []).filter((id) => !ids.includes(id)),
        })),
    };
    const eventEmitter = { emit: jest.fn() };
    const useCase = new ConnectionAccessUseCase(
        service as any,
        eventEmitter as any,
        {
            user: {
                uuid: 'owner-1',
                email: 'owner@example.test',
                organization: { uuid: ORG },
            },
        } as any,
    );
    return { useCase, service, eventEmitter };
};

describe('ConnectionAccessUseCase', () => {
    it('lists who may read a connection', async () => {
        const { useCase } = build({ granted: ['u1', 'u2'] });

        await expect(
            useCase.list({ teamId: TEAM, connectionId: 'conn-1' }),
        ).resolves.toEqual({ userIds: ['u1', 'u2'] });
    });

    it('replaces the set: grants the new members and revokes the dropped ones', async () => {
        const { useCase, service } = build({ granted: ['u1', 'u2'] });

        await useCase.replace({
            teamId: TEAM,
            connectionId: 'conn-1',
            userIds: ['u2', 'u3'],
        });

        expect(service.replaceGrants).toHaveBeenCalledWith('conn-1', [
            'u2',
            'u3',
        ]);
    });

    it('ignores users from outside the organization', async () => {
        const { useCase, service } = build({ granted: [] });

        await useCase.replace({
            teamId: TEAM,
            connectionId: 'conn-1',
            userIds: ['u3', 'stranger'],
        });

        expect(service.replaceGrants).toHaveBeenCalledWith('conn-1', ['u3']);
    });

    it('refuses a connection outside the caller’s workspace', async () => {
        const { useCase, service } = build({ inWorkspace: false });

        await expect(
            useCase.replace({
                teamId: TEAM,
                connectionId: 'other',
                userIds: ['u1'],
            }),
        ).rejects.toThrow(NotFoundException);
        expect(service.replaceGrants).not.toHaveBeenCalled();
    });

    it('logs an access change against the connection it changed', async () => {
        const { useCase, eventEmitter } = build({ granted: ['u1', 'u2'] });

        await useCase.replace({
            teamId: TEAM,
            connectionId: 'conn-1',
            userIds: ['u2', 'u3'],
        });

        expect(eventEmitter.emit).toHaveBeenCalledWith(
            AuditLogEvents.INTEGRATION,
            {
                organizationAndTeamData: {
                    organizationId: ORG,
                    teamId: TEAM,
                },
                userInfo: {
                    userId: 'owner-1',
                    userEmail: 'owner@example.test',
                },
                integration: {
                    platform: 'GITHUB',
                    integrationCategory: 'CODE_MANAGEMENT',
                    name: 'Clients',
                    authIntegration: { authDetails: { org: 'acme' } },
                },
                changes: {
                    access: {
                        previous: ['u1', 'u2'],
                        current: ['u2', 'u3'],
                    },
                },
                actionType: ActionType.EDIT,
            },
        );
    });

    it('does not write the grants when the connection cannot be read for the audit entry', async () => {
        const { useCase, service } = build({ granted: ['u1'] });
        service.connectionAuditInfo.mockRejectedValue(
            new Error('lookup failed'),
        );

        await expect(
            useCase.replace({
                teamId: TEAM,
                connectionId: 'conn-1',
                userIds: ['u2'],
            }),
        ).rejects.toThrow('lookup failed');
        expect(service.replaceGrants).not.toHaveBeenCalled();
    });
});
