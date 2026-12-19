import { ScanNotifications } from './scan-notifications';
import { SecurityScanRepository } from '../infrastructure/security-scan.repository';
import { NotificationEvent } from '@libs/notifications/domain/catalog/events';
import { SecurityScanStatus } from '../domain/security-scan.types';

const record = {
    _id: '6650a1b2c3d4e5f6a7b8c9d0',
    organizationId: 'org',
    repository: { id: '123', fullName: 'acme/api' },
    scheduleId: 'weekly',
    requestedBy: { userId: 'creator', email: 'private@example.org' },
    error: 'internal',
    businessPolicies: ['private'],
    applicationReport: { partial: true },
};

function setup(status: SecurityScanStatus) {
    const emit = jest.fn().mockResolvedValue(undefined);
    const notifications = new ScanNotifications({ emit } as any);
    const exec = jest
        .fn()
        .mockResolvedValueOnce({ ...record, status })
        .mockResolvedValue(null);
    const findOneAndUpdate = jest.fn(() => ({ exec }));
    const repo = new SecurityScanRepository(
        { findOneAndUpdate } as any,
        undefined,
        notifications,
    );
    return { repo, emit, findOneAndUpdate };
}

it.each([
    [SecurityScanStatus.COMPLETED, NotificationEvent.DEEP_SCAN_COMPLETED],
    [SecurityScanStatus.FAILED, NotificationEvent.DEEP_SCAN_FAILED],
    [
        SecurityScanStatus.STOPPED_BY_BUDGET,
        NotificationEvent.DEEP_SCAN_BUDGET_REACHED,
    ],
] as const)(
    'only the winning write for %s emits a minimal payload',
    async (status, event) => {
        const { repo, emit, findOneAndUpdate } = setup(status);
        await repo.update(record._id, { status });
        await repo.update(record._id, { status });
        expect(findOneAndUpdate).toHaveBeenCalledWith(
            expect.objectContaining({ status: { $in: ['queued', 'running'] } }),
            expect.anything(),
            expect.anything(),
        );
        expect(emit).toHaveBeenCalledTimes(1);
        expect(emit).toHaveBeenCalledWith({
            event,
            organizationId: 'org',
            repository: { id: '123', name: 'acme/api' },
            correlationId: record._id,
            recipients: { kind: 'user', userId: 'creator' },
            payload: {
                repoName: 'acme/api',
                scanId: record._id,
                scheduled: true,
                partial: true,
            },
        });
    },
);
it.each([
    SecurityScanStatus.RUNNING,
    SecurityScanStatus.QUEUED,
    SecurityScanStatus.CANCELLED,
])('does not send for %s', async (status) => {
    const { repo, emit } = setup(status);
    await repo.update(record._id, { status });
    expect(emit).not.toHaveBeenCalled();
});
it('emits once for a stale scan', async () => {
    const { repo, emit } = setup(SecurityScanStatus.FAILED);
    expect(await repo.failStale('org', { runningMs: 1, queuedMs: 1 })).toBe(1);
    expect(emit).toHaveBeenCalledTimes(1);
});
it('keeps the committed result when the notification outbox is down', async () => {
    const status = SecurityScanStatus.COMPLETED;
    const { repo, emit } = setup(status);
    emit.mockRejectedValueOnce(new Error('outbox unavailable'));
    await expect(repo.update(record._id, { status })).resolves.toMatchObject({
        status,
    });
});

it('says how many counts went up since the last scan, as a number only', async () => {
    const emit = jest.fn().mockResolvedValue(undefined);
    await new ScanNotifications({ emit } as any).ended({
        ...record,
        uuid: 'scan-1',
        status: SecurityScanStatus.COMPLETED,
        progress: [],
        applicationReport: {
            partial: false,
            since: {
                scanId: 's0',
                at: '2026-12-12T00:00:00.000Z',
                changes: [
                    { area: 'secrets', before: 0, now: 2 },
                    { area: 'cloud', account: 'prod', before: 3, now: 1 },
                ],
                notComparable: [],
            },
        },
    } as any);
    const payload = emit.mock.calls[0][0].payload;
    expect(payload.wentUp).toBe(1);
    expect(JSON.stringify(payload)).not.toMatch(/secrets|prod/);
});
