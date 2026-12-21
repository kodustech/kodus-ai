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

it('asks OSV during a scan only when Dependency alerts are on for that repository', async () => {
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

it('treats a failed lookup as no consent, told apart from alerts off', async () => {
    const processor = processorWith(
        jest.fn().mockRejectedValue(new Error('db')),
    );
    // Never true: nothing goes to OSV without a recorded yes.
    await expect(processor.osvAllowed(scan)).resolves.toBe('unknown');
});
