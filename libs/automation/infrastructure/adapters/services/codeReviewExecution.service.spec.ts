import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { CodeReviewExecutionService } from './codeReviewExecution.service';
import { AutomationExecutionService } from './automationExecution.service';
import { CodeReviewExecutionRepository } from '../repositories/codeReviewExecution.repository';

describe('CodeReviewExecutionService — monotonic non-regression', () => {
    const makeService = () => {
        const repository = {
            create: jest.fn(),
            update: jest.fn(),
            find: jest.fn(),
            findOne: jest.fn(),
            findManyByAutomationExecutionIds: jest.fn(),
            delete: jest.fn(),
            existsByAutomationExecutionAndStageStatus: jest.fn(),
        };
        const service = new CodeReviewExecutionService(repository as any);
        return { service, repository };
    };

    it.each([
        AutomationStatus.SUCCESS,
        AutomationStatus.ERROR,
        AutomationStatus.PARTIAL_ERROR,
        AutomationStatus.SKIPPED,
    ])(
        'never overwrites a %s row back to IN_PROGRESS',
        async (terminalStatus) => {
            const { service, repository } = makeService();
            const existing = { uuid: 'log-1', status: terminalStatus };
            repository.findOne.mockResolvedValue(existing);

            const result = await service.updateById('log-1', {
                status: AutomationStatus.IN_PROGRESS,
                message: 'late investigating event',
            });

            expect(result).toBe(existing);
            expect(repository.update).not.toHaveBeenCalled();
        },
    );

    it('applies a status guard when updating an IN_PROGRESS row to IN_PROGRESS', async () => {
        const { service, repository } = makeService();
        repository.findOne.mockResolvedValue({
            uuid: 'log-1',
            status: AutomationStatus.IN_PROGRESS,
        });
        repository.update.mockResolvedValue({
            uuid: 'log-1',
            status: AutomationStatus.IN_PROGRESS,
        });

        await service.updateById('log-1', {
            status: AutomationStatus.IN_PROGRESS,
            message: 'step 5',
        });

        expect(repository.update).toHaveBeenCalledWith(
            { uuid: 'log-1', status: AutomationStatus.IN_PROGRESS },
            { status: AutomationStatus.IN_PROGRESS, message: 'step 5' },
        );
    });

    it('updates directly when transitioning to a terminal status', async () => {
        const { service, repository } = makeService();
        const finishedAt = new Date();
        repository.update.mockResolvedValue({
            uuid: 'log-1',
            status: AutomationStatus.SUCCESS,
            finishedAt,
        });

        await service.updateById('log-1', {
            status: AutomationStatus.SUCCESS,
            finishedAt,
        });

        expect(repository.findOne).not.toHaveBeenCalled();
        expect(repository.update).toHaveBeenCalledWith(
            { uuid: 'log-1' },
            { status: AutomationStatus.SUCCESS, finishedAt },
        );
    });

    it('returns null without writing when findOne returns null on non-terminal update', async () => {
        const { service, repository } = makeService();
        repository.findOne.mockResolvedValue(null);

        const result = await service.updateById('log-missing', {
            status: AutomationStatus.IN_PROGRESS,
            message: 'step 1',
        });

        expect(result).toBeNull();
        expect(repository.update).not.toHaveBeenCalled();
    });
});

describe('CodeReviewExecutionRepository — conditional status update reload', () => {
    it('reloads the updated row by uuid instead of stale pre-update status filter', async () => {
        const ormRepo = {
            update: jest.fn().mockResolvedValue({ affected: 1 }),
            findOne: jest.fn().mockResolvedValue({
                uuid: 'log-1',
                status: AutomationStatus.IN_PROGRESS,
                message: 'step 1',
            }),
        };
        const repo = new CodeReviewExecutionRepository(ormRepo as any);

        const updated = await repo.update(
            { uuid: 'log-1', status: AutomationStatus.PENDING } as any,
            { status: AutomationStatus.IN_PROGRESS, message: 'step 1' },
        );

        expect(ormRepo.update).toHaveBeenCalledWith(
            { uuid: 'log-1', status: AutomationStatus.PENDING },
            { status: AutomationStatus.IN_PROGRESS, message: 'step 1' },
        );
        expect(ormRepo.findOne).toHaveBeenCalledWith({
            where: { uuid: 'log-1' },
        });
        expect(updated?.status).toBe(AutomationStatus.IN_PROGRESS);
    });
});

describe('AutomationExecutionService — finalizeInProgressStageLogs', () => {
    it('conditionally updates only IN_PROGRESS rows, sets message and metadata.label, and skips rows that already completed', async () => {
        const codeReviewExecutionService = {
            find: jest.fn().mockResolvedValue([
                {
                    uuid: 'log-with-label',
                    message: 'Generalist Agent — investigating...',
                    metadata: {
                        visibility: 'secondary',
                        label: 'Generalist Agent — investigating...',
                    },
                    status: AutomationStatus.IN_PROGRESS,
                },
                {
                    uuid: 'log-without-label',
                    message: 'Starting...',
                    status: AutomationStatus.IN_PROGRESS,
                },
                {
                    uuid: 'log-already-completed',
                    message: 'Generalist Agent — investigating...',
                    status: AutomationStatus.IN_PROGRESS,
                },
            ]),
            update: jest
                .fn()
                .mockResolvedValueOnce({ uuid: 'log-with-label' })
                .mockResolvedValueOnce({ uuid: 'log-without-label' })
                .mockResolvedValueOnce(null),
        };
        const service = new AutomationExecutionService(
            {} as any,
            codeReviewExecutionService as any,
            { emit: jest.fn() } as any,
        );

        const count = await service.finalizeInProgressStageLogs(
            'exec-1',
            AutomationStatus.ERROR,
            'Review failed',
        );

        expect(count).toBe(2);
        expect(codeReviewExecutionService.update).toHaveBeenCalledWith(
            { uuid: 'log-with-label', status: AutomationStatus.IN_PROGRESS },
            expect.objectContaining({
                status: AutomationStatus.ERROR,
                message: 'Review failed',
                metadata: {
                    visibility: 'secondary',
                    label: 'Generalist Agent — investigating... (Review failed)',
                },
                finishedAt: expect.any(Date),
            }),
        );
        expect(codeReviewExecutionService.update).toHaveBeenCalledWith(
            { uuid: 'log-without-label', status: AutomationStatus.IN_PROGRESS },
            expect.objectContaining({
                status: AutomationStatus.ERROR,
                message: 'Review failed',
                finishedAt: expect.any(Date),
            }),
        );
        const withoutLabelCall =
            codeReviewExecutionService.update.mock.calls[1][1];
        expect(withoutLabelCall.metadata).toBeUndefined();
    });
});

describe('AutomationExecutionService — updateStageLog boolean persistence outcome (#46)', () => {
    it('returns true when updateById persists a row, false when it returns null, and false when it throws', async () => {
        const codeReviewExecutionService = {
            updateById: jest
                .fn()
                .mockResolvedValueOnce({
                    uuid: 'log-1',
                    status: AutomationStatus.SUCCESS,
                })
                .mockResolvedValueOnce(null)
                .mockRejectedValueOnce(new Error('transient db timeout')),
        };
        const service = new AutomationExecutionService(
            {} as any,
            codeReviewExecutionService as any,
            { emit: jest.fn() } as any,
        );

        await expect(
            service.updateStageLog('log-1', {
                status: AutomationStatus.SUCCESS,
            }),
        ).resolves.toBe(true);
        await expect(
            service.updateStageLog('log-missing', {
                status: AutomationStatus.SUCCESS,
            }),
        ).resolves.toBe(false);
        await expect(
            service.updateStageLog('log-err', {
                status: AutomationStatus.SUCCESS,
            }),
        ).resolves.toBe(false);
    });

    it('returns false when real CodeReviewExecutionService.updateById rejects a non-terminal regression on a terminal row (#46)', async () => {
        const repo = {
            create: jest.fn(),
            update: jest.fn(),
            find: jest.fn(),
            findOne: jest.fn().mockResolvedValue({
                uuid: 'log-done',
                status: AutomationStatus.SUCCESS,
            }),
            findManyByAutomationExecutionIds: jest.fn(),
            delete: jest.fn(),
            existsByAutomationExecutionAndStageStatus: jest.fn(),
        };
        const codeReviewExecutionService = new CodeReviewExecutionService(
            repo as any,
        );
        const service = new AutomationExecutionService(
            {} as any,
            codeReviewExecutionService as any,
            { emit: jest.fn() } as any,
        );

        await expect(
            service.updateStageLog('log-done', {
                status: AutomationStatus.IN_PROGRESS,
                message: 'late investigating event',
            }),
        ).resolves.toBe(false);
        expect(repo.update).not.toHaveBeenCalled();
    });
});

describe('AutomationExecutionService — updateCodeReview guards finished parent executions (#47)', () => {
    it('does not reopen a terminal parent execution or insert an orphan child log when an in-flight IN_PROGRESS trace arrives late', async () => {
        const parentRow = {
            uuid: 'exec-ultra-1',
            status: AutomationStatus.PARTIAL_ERROR,
        };
        const ormRepo = {
            update: jest.fn(async (where: any, data: any) => {
                // Simulate Postgres evaluating WHERE uuid = $1 AND status NOT IN (...)
                if (where.uuid !== parentRow.uuid) {
                    return { affected: 0 };
                }
                if (where.status && typeof where.status === 'object') {
                    // TypeORM Not(In([...])) operator
                    const excluded: string[] =
                        where.status._value?._value ?? [];
                    if (excluded.includes(parentRow.status)) {
                        return { affected: 0 };
                    }
                } else if (
                    typeof where.status === 'string' &&
                    where.status !== parentRow.status
                ) {
                    return { affected: 0 };
                }
                if (data.status) {
                    parentRow.status = data.status;
                }
                return { affected: 1 };
            }),
            findOne: jest.fn(async () => ({ ...parentRow })),
        };
        const { AutomationExecutionRepository } = await import(
            '../repositories/automationExecution.repository'
        );
        const repo = new AutomationExecutionRepository(ormRepo as any);
        const codeReviewExecutionService = {
            create: jest.fn(),
        };
        const eventEmitter = { emit: jest.fn() };
        const service = new AutomationExecutionService(
            repo as any,
            codeReviewExecutionService as any,
            eventEmitter as any,
        );

        const result = await service.updateCodeReview(
            { uuid: 'exec-ultra-1' },
            { status: AutomationStatus.IN_PROGRESS },
            'Generalist Agent — investigating...',
            'AgentReview::generalist',
        );

        expect(result).toBeNull();
        expect(parentRow.status).toBe(AutomationStatus.PARTIAL_ERROR);
        expect(codeReviewExecutionService.create).not.toHaveBeenCalled();
        expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('closes a child stage log immediately if the parent became terminal between update and child create (#47)', async () => {
        const repo = {
            update: jest.fn().mockResolvedValue({
                uuid: 'exec-race-1',
                status: AutomationStatus.IN_PROGRESS,
            }),
            findById: jest.fn().mockResolvedValue({
                uuid: 'exec-race-1',
                status: AutomationStatus.PARTIAL_ERROR,
                errorMessage: 'Review completed with partial errors',
            }),
        };
        const codeReviewExecutionService = {
            create: jest.fn().mockResolvedValue({
                uuid: 'orphan-log-1',
                status: AutomationStatus.IN_PROGRESS,
            }),
            updateById: jest.fn().mockResolvedValue({
                uuid: 'orphan-log-1',
                status: AutomationStatus.PARTIAL_ERROR,
            }),
        };
        const eventEmitter = { emit: jest.fn() };
        const service = new AutomationExecutionService(
            repo as any,
            codeReviewExecutionService as any,
            eventEmitter as any,
        );

        const result = await service.updateCodeReview(
            { uuid: 'exec-race-1' },
            { status: AutomationStatus.IN_PROGRESS },
            'Generalist Agent — investigating...',
            'AgentReview::generalist',
        );

        expect(result).toBeNull();
        expect(codeReviewExecutionService.updateById).toHaveBeenCalledWith(
            'orphan-log-1',
            expect.objectContaining({
                status: AutomationStatus.PARTIAL_ERROR,
                finishedAt: expect.any(Date),
            }),
        );
        expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('returns the stageLog without emitting IN_PROGRESS if the compensating close fails (#47)', async () => {
        const repo = {
            update: jest.fn().mockResolvedValue({
                uuid: 'exec-race-2',
                status: AutomationStatus.IN_PROGRESS,
            }),
            findById: jest.fn().mockResolvedValue({
                uuid: 'exec-race-2',
                status: AutomationStatus.SUCCESS,
            }),
        };
        const codeReviewExecutionService = {
            create: jest.fn().mockResolvedValue({
                uuid: 'orphan-log-2',
                status: AutomationStatus.IN_PROGRESS,
            }),
            updateById: jest.fn().mockRejectedValue(new Error('transient db')),
        };
        const eventEmitter = { emit: jest.fn() };
        const service = new AutomationExecutionService(
            repo as any,
            codeReviewExecutionService as any,
            eventEmitter as any,
        );

        const result = await service.updateCodeReview(
            { uuid: 'exec-race-2' },
            { status: AutomationStatus.IN_PROGRESS },
            'Generalist Agent — investigating...',
            'AgentReview::generalist',
        );

        expect(result?.stageLog?.uuid).toBe('orphan-log-2');
        expect(result?.execution.status).toBe(AutomationStatus.SUCCESS);
        expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('sweeps IN_PROGRESS stage logs before emitting the terminal execution event (#47)', async () => {
        const order: string[] = [];
        const repo = {
            update: jest.fn().mockResolvedValue({
                uuid: 'exec-term-1',
                status: AutomationStatus.SUCCESS,
                dataExecution: {
                    organizationAndTeamData: { organizationId: 'org-1' },
                },
            }),
        };
        const codeReviewExecutionService = {
            create: jest.fn().mockResolvedValue({
                uuid: 'log-done-1',
                status: AutomationStatus.SUCCESS,
            }),
            find: jest.fn().mockResolvedValue([
                {
                    uuid: 'log-lingering-1',
                    status: AutomationStatus.IN_PROGRESS,
                    message: 'Generalist Agent — investigating...',
                },
            ]),
            update: jest.fn(async () => {
                order.push('sweep');
                return { uuid: 'log-lingering-1' };
            }),
        };
        const eventEmitter = {
            emit: jest.fn(() => {
                order.push('emit');
            }),
        };
        const service = new AutomationExecutionService(
            repo as any,
            codeReviewExecutionService as any,
            eventEmitter as any,
        );

        await service.updateCodeReview(
            { uuid: 'exec-term-1' },
            { status: AutomationStatus.SUCCESS },
            'Code review finished',
            'Kody Review Finished',
        );

        expect(order).toEqual(['sweep', 'emit']);
    });

    it('uses conditional status filter on orphan child compensation and preserves concurrent terminal child status (#47)', async () => {
        const repo = {
            update: jest.fn().mockResolvedValue({
                uuid: 'exec-race-3',
                status: AutomationStatus.PENDING,
            }),
            findById: jest.fn().mockResolvedValue({
                uuid: 'exec-race-3',
                status: AutomationStatus.ERROR,
                errorMessage: 'Watchdog timeout',
            }),
        };
        const codeReviewExecutionService = {
            create: jest.fn().mockResolvedValue({
                uuid: 'orphan-pending-1',
                status: AutomationStatus.PENDING,
            }),
            update: jest.fn().mockResolvedValue(null),
            findOne: jest.fn().mockResolvedValue({
                uuid: 'orphan-pending-1',
                status: AutomationStatus.SUCCESS,
            }),
        };
        const eventEmitter = { emit: jest.fn() };
        const service = new AutomationExecutionService(
            repo as any,
            codeReviewExecutionService as any,
            eventEmitter as any,
        );

        const result = await service.updateCodeReview(
            { uuid: 'exec-race-3' },
            { status: AutomationStatus.PENDING },
            'Queued',
            'AgentReview::generalist',
        );

        expect(codeReviewExecutionService.update).toHaveBeenCalledWith(
            { uuid: 'orphan-pending-1', status: AutomationStatus.PENDING },
            expect.objectContaining({
                status: AutomationStatus.ERROR,
                finishedAt: expect.any(Date),
            }),
        );
        expect(codeReviewExecutionService.findOne).toHaveBeenCalledWith({
            uuid: 'orphan-pending-1',
        });
        expect(result).toBeNull();
        expect(eventEmitter.emit).not.toHaveBeenCalled();
    });
});
