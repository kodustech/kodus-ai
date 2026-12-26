import { SecurityScanJobProcessor } from './security-scan-job.processor';
import { monitorKey } from '../domain/advisory-monitor-key';
import type { SecurityScanRecord } from '../domain/security-scan.types';

const scan = {
    organizationId: 'org',
    teamId: 'team',
    repository: { id: '1', platform: 'GITHUB', host: 'github.com' },
} as SecurityScanRecord;
const processorWith = (exists: jest.Mock) =>
    new (SecurityScanJobProcessor as any)(...Array(12).fill({}), {
        exists,
    }) as {
        osvAllowed(scan: SecurityScanRecord): Promise<boolean | 'unknown'>;
    };

it('asks OSV during a scan only when the team lets that repository be checked', async () => {
    const exists = jest
        .fn()
        .mockResolvedValueOnce({ _id: 'x' })
        .mockResolvedValueOnce(null);
    const processor = processorWith(exists);
    await expect(processor.osvAllowed(scan)).resolves.toBe(true);
    expect(exists).toHaveBeenCalledWith({ _id: monitorKey(scan) });
    await expect(processor.osvAllowed(scan)).resolves.toBe(false);
    // A scan without Supply Chain never asks.
    await expect(
        processor.osvAllowed({
            ...scan,
            analyses: ['code'],
        } as SecurityScanRecord),
    ).resolves.toBe(false);
    expect(exists).toHaveBeenCalledTimes(2);
});

it('treats a failed lookup as no consent, told apart from the check being off', async () => {
    const processor = processorWith(
        jest.fn().mockRejectedValue(new Error('db')),
    );
    // Never true: nothing goes to OSV without a recorded yes.
    await expect(processor.osvAllowed(scan)).resolves.toBe('unknown');
});

it('queues one check of the packages of a finished scan, only on a record that already allows it', async () => {
    const updateOne = jest.fn(() => ({ exec: async () => ({}) }));
    const processor = new (SecurityScanJobProcessor as any)(
        ...Array(12).fill({}),
        { updateOne },
    ) as { queueAdvisoryCheck(scan: SecurityScanRecord): Promise<void> };
    await processor.queueAdvisoryCheck({
        ...scan,
        analyses: ['code'],
    } as SecurityScanRecord);
    expect(updateOne).not.toHaveBeenCalled();
    await processor.queueAdvisoryCheck({
        ...scan,
        analyses: ['supply'],
    } as SecurityScanRecord);
    // No upsert: a scan never gives the permission itself.
    expect(updateOne).toHaveBeenCalledWith(
        { _id: monitorKey(scan) },
        { $set: { nextCheck: new Date(0) }, $unset: { claim: 1 } },
    );
});
