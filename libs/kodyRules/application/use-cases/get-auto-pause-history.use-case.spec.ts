import { BadRequestException } from '@nestjs/common';

import { KodyRulesStatus } from '@libs/kodyRules/domain/interfaces/kodyRules.interface';

import { GetAutoPauseHistoryUseCase } from './get-auto-pause-history.use-case';

const ORG = 'org-1';

const record = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    organizationId: ORG,
    ruleId: `rule-${id}`,
    ruleTitle: `Title when paused ${id}`,
    repositoryId: 'repo-a',
    directoryId: null,
    origin: null,
    state: 'ignored',
    pausedAt: new Date('2026-12-01T06:00:00Z'),
    windowStart: new Date('2026-11-01T06:00:00Z'),
    windowEnd: new Date('2026-12-01T06:00:00Z'),
    triggers: 14,
    implemented: 2,
    rate: 0.14,
    thumbsUp: 0,
    thumbsDown: 0,
    resumedAt: null,
    resumedBy: null,
    ...over,
});

const OBJECT_ID = '64b7f0c2a1b2c3d4e5f60718';

describe('GetAutoPauseHistoryUseCase', () => {
    let autoPauses: { findHistory: jest.Mock };
    let kodyRulesService: { findRulesIndex: jest.Mock };
    let useCase: GetAutoPauseHistoryUseCase;

    const page = (records: unknown[], total = records.length) =>
        autoPauses.findHistory.mockResolvedValue({
            records,
            total,
            firstPausedAt: new Date('2026-10-23T06:00:00Z'),
        });

    beforeEach(() => {
        autoPauses = { findHistory: jest.fn() };
        kodyRulesService = {
            // The rules index: titles and statuses, never the rule bodies.
            findRulesIndex: jest.fn().mockResolvedValue([
                {
                    uuid: 'rule-1',
                    title: 'Renamed since',
                    status: KodyRulesStatus.PAUSED,
                },
                {
                    uuid: 'rule-2',
                    title: 'Deleted one',
                    status: KodyRulesStatus.DELETED,
                },
            ]),
        };
        useCase = new GetAutoPauseHistoryUseCase(
            autoPauses as any,
            kodyRulesService as any,
        );
    });

    it('lists every repository for a member who reads them all, and says what became of each rule', async () => {
        page([
            record('1'),
            record('2', {
                resumedAt: new Date('2026-12-02T10:00:00Z'),
                resumedBy: { userId: 'u-1', userEmail: 'admin@example.com' },
            }),
            record('3'),
        ]);

        const result = await useCase.execute({
            organizationId: ORG,
            readableRepositories: null,
        });

        expect(autoPauses.findHistory).toHaveBeenCalledWith({
            organizationId: ORG,
            repositoryIds: undefined,
            directoryId: undefined,
            after: undefined,
            limit: 21,
        });
        expect(kodyRulesService.findRulesIndex).toHaveBeenCalledWith(ORG);
        expect(result.total).toBe(3);
        expect(result.firstPausedAt).toEqual(new Date('2026-10-23T06:00:00Z'));
        expect(result.nextCursor).toBeNull();
        expect(result.items).toEqual([
            expect.objectContaining({
                id: '1',
                ruleId: 'rule-1',
                ruleTitle: 'Renamed since',
                ruleExists: true,
                currentStatus: KodyRulesStatus.PAUSED,
                resumedAt: null,
                resumedBy: null,
            }),
            expect.objectContaining({
                id: '2',
                ruleTitle: 'Title when paused 2',
                ruleExists: false,
                currentStatus: KodyRulesStatus.DELETED,
                resumedBy: 'admin@example.com',
            }),
            expect.objectContaining({
                id: '3',
                ruleTitle: 'Title when paused 3',
                ruleExists: false,
                currentStatus: null,
            }),
        ]);
        expect(result.items[0]).not.toHaveProperty('organizationId');
    });

    it('limits a scoped member to global rules and the repositories they read', async () => {
        page([]);

        await useCase.execute({
            organizationId: ORG,
            repositoryId: 'global',
            directoryId: 'dir-ignored',
            readableRepositories: ['repo-a'],
        });

        expect(autoPauses.findHistory).toHaveBeenCalledWith(
            expect.objectContaining({
                repositoryIds: ['global', 'repo-a'],
                directoryId: undefined,
            }),
        );
    });

    it('a repository page lists that repository, or one of its directories', async () => {
        page([]);

        await useCase.execute({
            organizationId: ORG,
            repositoryId: 'repo-a',
            directoryId: 'dir-1',
            readableRepositories: ['repo-a'],
        });

        expect(autoPauses.findHistory).toHaveBeenCalledWith(
            expect.objectContaining({
                repositoryIds: ['repo-a'],
                directoryId: 'dir-1',
            }),
        );
    });

    it('pages: a full page hands back a cursor that resumes after its last record', async () => {
        const pausedAt = new Date('2026-11-15T06:00:00Z');
        page(
            Array.from({ length: 3 }, (_, i) =>
                record(i === 1 ? OBJECT_ID : `id-${i}`, { pausedAt }),
            ),
            40,
        );

        const first = await useCase.execute({
            organizationId: ORG,
            limit: 2,
            readableRepositories: null,
        });

        expect(first.items).toHaveLength(2);
        expect(first.nextCursor).toEqual(expect.any(String));

        page([]);
        await useCase.execute({
            organizationId: ORG,
            limit: 2,
            cursor: first.nextCursor!,
            readableRepositories: null,
        });

        expect(autoPauses.findHistory).toHaveBeenLastCalledWith(
            expect.objectContaining({
                after: { pausedAt, id: OBJECT_ID },
                limit: 3,
            }),
        );
    });

    it('caps the page size', async () => {
        page([]);

        await useCase.execute({
            organizationId: ORG,
            limit: 5000,
            readableRepositories: null,
        });

        expect(autoPauses.findHistory).toHaveBeenCalledWith(
            expect.objectContaining({ limit: 101 }),
        );
    });

    it.each([
        'not-a-cursor',
        Buffer.from('{"p":"x","i":"y"}').toString('base64url'),
    ])('refuses a cursor it did not issue (%s)', async (cursor) => {
        await expect(
            useCase.execute({
                organizationId: ORG,
                cursor,
                readableRepositories: null,
            }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(autoPauses.findHistory).not.toHaveBeenCalled();
    });
});
