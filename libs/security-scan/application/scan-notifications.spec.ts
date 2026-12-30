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
            { _id: record._id, status: { $in: ['queued', 'running'] } },
            {
                $set: { status },
                $unset: {
                    activeKey: '',
                    runningJobId: '',
                    leaseExpiresAt: '',
                    committedSpend: '',
                },
            },
            { returnDocument: 'after' },
        );
        expect(findOneAndUpdate).toHaveBeenCalledTimes(2);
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

describe('owners of new findings', () => {
    const scan = {
        ...record,
        uuid: 'scan-1',
        repository: {
            id: '123',
            fullName: 'acme/api',
            platform: 'github',
            host: 'github.com',
        },
        status: SecurityScanStatus.COMPLETED,
        progress: [],
        createdAt: '2026-12-15T10:00:00.000Z',
        startedAt: '2026-12-15T10:01:00.000Z',
    } as any;
    const found = [
        {
            uuid: 'proven-1',
            filePath: 'src/invoices.ts',
            startLine: 12,
            vulnerabilityClass: 'authz',
            owner: {
                gitId: '',
                username: 'alice',
                email: 'Alice@Example.com',
                origin: 'codeowners',
            },
            evidence: { verified: true },
        },
        {
            uuid: 'question-1',
            filePath: 'src/export.ts',
            startLine: 4,
            vulnerabilityClass: 'injection',
            owner: {
                gitId: '',
                username: 'alice',
                email: 'alice@example.com',
                origin: 'last_author',
            },
            evidence: { verified: false },
        },
        {
            uuid: 'team-1',
            filePath: 'infra/main.tf',
            vulnerabilityClass: 'misconfiguration',
            owner: {
                gitId: '',
                username: '@acme/platform',
                origin: 'codeowners',
            },
            evidence: { verified: true },
        },
    ];

    async function run(findings = found) {
        const emit = jest.fn().mockResolvedValue(undefined);
        const findNewScanFindingOwners = jest.fn().mockResolvedValue(findings);
        await new ScanNotifications({ emit } as any, {
            findNewScanFindingOwners,
        }).ended(scan);
        return { emit, findNewScanFindingOwners };
    }

    it('sends each owner with an address one notice, to that address, with the plain line and the link', async () => {
        const { emit, findNewScanFindingOwners } = await run();
        expect(findNewScanFindingOwners).toHaveBeenCalledWith({
            organizationId: 'org',
            repositoryPlatform: 'github',
            repositoryHost: 'github.com',
            repositoryId: '123',
            since: '2026-12-15T10:01:00.000Z',
        });
        const owned = emit.mock.calls
            .map(([m]) => m)
            .filter(
                (m) => m.event === NotificationEvent.DEEP_SCAN_OWNED_FINDINGS,
            );
        expect(owned).toHaveLength(1);
        expect(owned[0].recipients).toEqual({
            kind: 'email',
            email: 'alice@example.com',
        });
        expect(owned[0].correlationId).not.toContain('@');
        expect(owned[0].payload).toMatchObject({
            owner: 'alice',
            total: 2,
            tiers: { proven: 1, assumes: 0, questions: 1 },
        });
        expect(owned[0].payload.lines[0]).toBe(
            'At src/invoices.ts:12, someone may read or change data, or run actions, they should not. How sure: proven. Next step: open it in Kodus and apply its fix.',
        );
    });

    it('tells a finding with no independent check only as its open question', async () => {
        const { emit } = await run();
        const owned = emit.mock.calls
            .map(([m]) => m)
            .find(
                (m) => m.event === NotificationEvent.DEEP_SCAN_OWNED_FINDINGS,
            );
        expect(owned.payload.lines[1]).toBe(
            'Open question: at src/export.ts:4, can input run as code or as part of a query (injection)? The independent check could not judge it. Next step: open it in Kodus and confirm or dismiss it.',
        );
    });

    it('names every owner in the scan notice, the ones without an address included', async () => {
        const { emit } = await run();
        const completed = emit.mock.calls
            .map(([m]) => m)
            .find((m) => m.event === NotificationEvent.DEEP_SCAN_COMPLETED);
        expect(completed.payload.owners).toEqual([
            { name: 'alice', count: 2 },
            { name: '@acme/platform', count: 1 },
        ]);
    });

    it('keeps the scan notice when the owners cannot be read', async () => {
        const emit = jest.fn().mockResolvedValue(undefined);
        await new ScanNotifications({ emit } as any, {
            findNewScanFindingOwners: jest
                .fn()
                .mockRejectedValue(new Error('down')),
        }).ended(scan);
        expect(emit).toHaveBeenCalledTimes(1);
        expect(emit.mock.calls[0][0].event).toBe(
            NotificationEvent.DEEP_SCAN_COMPLETED,
        );
    });

    it('tells no owner about a scan that failed', async () => {
        const emit = jest.fn().mockResolvedValue(undefined);
        const findNewScanFindingOwners = jest.fn().mockResolvedValue(found);
        await new ScanNotifications({ emit } as any, {
            findNewScanFindingOwners,
        }).ended({ ...scan, status: SecurityScanStatus.FAILED });
        expect(findNewScanFindingOwners).not.toHaveBeenCalled();
        expect(emit).toHaveBeenCalledTimes(1);
    });
});
