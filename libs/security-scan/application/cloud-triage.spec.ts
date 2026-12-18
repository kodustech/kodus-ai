import { resolveTriage, triageInput, TRIAGE_FINDINGS } from './cloud-triage';
import type { AccountSummary } from '../domain/application-report';

const account = (n: number): AccountSummary => ({
    connectionId: 'c_' + 'a'.repeat(32),
    name: 'Prod',
    status: 'read',
    total: n,
    findings: Array.from({ length: n }, (_, i) => ({
        severity: i ? 'low' : 'critical',
        kind: i ? 'hygiene' : 'exposure',
        title: i ? 'Access logging is off\u0007' : 'Bucket is public',
        resource: 'bucket-' + i,
        source: 'S3',
        ...(i === 0 && {
            code: {
                repository: 'infra',
                file: 's3.tf',
                line: 3,
                address: 'aws_s3_bucket.b',
            },
            usedIn: [
                { file: 'src/upload.ts', line: 42, text: 'put(bucket-0)' },
            ],
        }),
    })),
});

it('numbers the worst findings, capped, with where they are declared and used', () => {
    const { input, rows } = triageInput(
        [account(60)],
        ['Customer data is never public'],
    );
    expect(rows).toHaveLength(TRIAGE_FINDINGS);
    expect(input.findings[0]).toMatchObject({
        id: 0,
        title: 'Bucket is public',
        terraform: 's3.tf:3',
        usedIn: ['src/upload.ts:42 put(bucket-0)'],
    });
    expect(JSON.stringify(input)).not.toContain('\u0007');
    expect(input.policies).toEqual(['Customer data is never public']);
});

it('keeps only priorities about findings the read found, grouped, without code lines', () => {
    const { rows } = triageInput([account(3)]);
    const priorities = resolveTriage(
        {
            priorities: [
                {
                    findings: [0, 1, 1, 99],
                    title: 'Public bucket with uploads',
                    why: 'Holds customer uploads',
                    impact: 'Anyone can read them',
                    fix: 'Block public access in s3.tf',
                },
                {
                    findings: [42],
                    title: 'Invented',
                    why: 'x',
                    impact: 'x',
                    fix: 'x',
                },
            ],
        },
        rows,
    );
    expect(priorities).toHaveLength(1);
    expect(priorities[0].findings.map((f) => f.resource)).toEqual([
        'bucket-0',
        'bucket-1',
    ]);
    expect(priorities[0].findings[0]).toMatchObject({ account: 'Prod' });
    expect(JSON.stringify(priorities)).not.toContain('upload.ts');
});

it('gives the review the fixed version and the recommendation as text', () => {
    const { input } = triageInput([
        {
            ...account(1),
            findings: [
                {
                    severity: 'high',
                    kind: 'vulnerability',
                    title: 'CVE-2026-1',
                    resource: 'api',
                    source: 'Security Hub',
                    detail: 'Inspector',
                    package: 'openssl',
                    fixedIn: '3.0.9',
                    fixText: 'Upgrade openssl.\u0007',
                },
            ],
        },
    ]);
    expect(input.findings[0]).toMatchObject({
        detail: 'Inspector',
        package: 'openssl fixed in 3.0.9',
        recommendation: 'Upgrade openssl. ',
    });
});
