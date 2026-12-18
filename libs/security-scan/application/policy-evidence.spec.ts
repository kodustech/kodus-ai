import { policyEvidence } from './policy-evidence';
import type { SecurityScanRecord } from '../domain/security-scan.types';
const scan = {
    repository: { fullName: 'demo/cart' },
    analyses: ['infrastructure'],
    includeLinkedRepositories: true,
    businessPolicies: ['Use node:24', 'Keep backups'],
} as SecurityScanRecord;
const report = {
    partial: false,
    buckets: [],
    sources: ['cart', 'api'].map((n, i) => ({
        repository: { fullName: 'demo/' + n },
        resources: [
            {
                kind: 'image',
                name: i ? 'node:22' : 'node:24',
                path: 'Dockerfile',
                line: 1,
            },
        ],
        packages: [],
        partial: false,
    })),
} as NonNullable<SecurityScanRecord['applicationReport']>;
const text = {
    summary: 'Versions differ',
    limitations: 'Build declarations only',
};
const result = {
    ...text,
    policies: [
        { ...text, index: 0, citations: [0, 1] },
        { ...text, index: 1, citations: [] },
    ],
};
it('resolves citations locally and keeps an unsupported policy inconclusive', () => {
    const { input, resolve } = policyEvidence(scan, [], report);
    expect(JSON.stringify(input)).not.toMatch(/demo|Dockerfile/);
    const review = resolve(result);
    expect(review.policies[0].evidence.map((r) => r.source)).toEqual([
        'demo/cart · Dockerfile:1',
        'demo/api · Dockerfile:1',
    ]);
    expect(review.policies[1]).toMatchObject({ summary: '', evidence: [] });
    expect(review.partial).toBe(false);
});
it('rejects invented references and duplicate or missing policy IDs', () => {
    const { resolve } = policyEvidence(scan, [], report);
    expect(() =>
        resolve({
            ...result,
            policies: [
                result.policies[0],
                { ...result.policies[1], citations: [9] },
            ],
        }),
    ).toThrow('Unknown evidence');
    expect(() =>
        resolve({
            ...result,
            policies: [result.policies[0], result.policies[0]],
        }),
    ).toThrow('Invalid policy');
    expect(() =>
        resolve({ ...result, policies: [result.policies[0]] }),
    ).toThrow('Missing policy');
});
it('excludes other sources without opt-in and flags missing linked coverage', () => {
    const { input } = policyEvidence(
        { ...scan, includeLinkedRepositories: false },
        [],
        report,
    );
    expect(input.policies[0].sample).toHaveLength(1);
    expect(
        policyEvidence(scan, [], {
            ...report,
            sources: report.sources.slice(0, 1),
        }).input.partial,
    ).toBe(true);
});

it('shares a bounded sample across large and small repositories', () => {
    const [first, second] = report.sources;
    const many = {
        ...first,
        resources: Array.from({ length: 50 }, (_, i) => ({
            ...first.resources[0],
            name: 'entry-' + i,
        })),
    };
    const { input } = policyEvidence(scan, [], {
        ...report,
        sources: [many, second],
    });
    expect(input.partial).toBe(true);
    expect(input.policies[0].sample).toHaveLength(8);
    expect(input.policies[0].sample).toContainEqual(
        expect.objectContaining({ origin: 'R2', label: 'image node:22' }),
    );
});

it('lets a policy cite what the account read found, under Cloud Environment', () => {
    const cloud = {
        ...scan,
        analyses: ['cloud'],
        includeLinkedRepositories: false,
        businessPolicies: ['Customer data is never public'],
    } as SecurityScanRecord;
    const withAccount = {
        ...report,
        sources: [],
        accounts: [
            {
                connectionId: 'c_' + 'a'.repeat(32),
                name: 'Prod',
                status: 'read',
                total: 1,
                findings: [
                    {
                        severity: 'critical',
                        title: 'Bucket is public',
                        resource: 'uploads',
                        source: 'S3',
                        code: {
                            repository: 'infra',
                            file: 's3.tf',
                            line: 3,
                            address: 'aws_s3_bucket.uploads',
                        },
                    },
                ],
            },
        ],
    } as NonNullable<SecurityScanRecord['applicationReport']>;
    const evidence = policyEvidence(cloud, [], withAccount);
    expect(evidence.input.policies[0].sample).toEqual([
        {
            id: 0,
            label: 'critical · Bucket is public · uploads',
            origin: 'cloud',
        },
    ]);
    expect(
        evidence.resolve({
            summary: 'Broken',
            limitations: 'One account',
            policies: [
                {
                    index: 0,
                    summary: 'The uploads bucket is public',
                    limitations: 'Read once',
                    citations: [0],
                },
            ],
        }).policies[0].evidence,
    ).toEqual([
        {
            label: 'critical · Bucket is public · uploads',
            source: 'Prod · s3.tf:3',
        },
    ]);
});
