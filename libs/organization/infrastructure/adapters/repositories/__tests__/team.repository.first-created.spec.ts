import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';

import { TeamDatabaseRepository } from '../team.repository';

// The org's workspace team: the active one, and with none active the oldest pending one (`find` is ordered by createdAt).
describe('TeamDatabaseRepository.findFirstCreatedTeam', () => {
    const repo = (rows: Array<{ uuid: string; status: STATUS }>) =>
        new TeamDatabaseRepository({ find: jest.fn(async () => rows) } as never, {} as never);

    it('is the active team when the org has one', async () => {
        const team = await repo([
            { uuid: 'pending-old', status: STATUS.PENDING },
            { uuid: 'active', status: STATUS.ACTIVE },
        ]).findFirstCreatedTeam('org');
        expect(team?.uuid).toBe('active');
    });

    it('is the oldest pending team when several are pending and none is active', async () => {
        const team = await repo([
            { uuid: 'pending-old', status: STATUS.PENDING },
            { uuid: 'pending-new', status: STATUS.PENDING },
        ]).findFirstCreatedTeam('org');
        expect(team?.uuid).toBe('pending-old');
    });
});
