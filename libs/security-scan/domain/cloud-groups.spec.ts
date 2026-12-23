import { findUnconditionalOrders } from './advice-guard';
import {
    advisoryOf,
    cloudCatalogSteps,
    cloudGroupCopy,
    cloudGroupKey,
    cloudOrder,
    compareCloudGroups,
    countIsFloor,
    countText,
    keepFindings,
    severeCut,
    type CloudKind,
    type CloudSeverity,
} from './cloud-groups';

// The scoreboard's own rule: a step must pass both guards.
const scoreboard = require('../../../evals/security-scan/scoreboard-rules');

const group = (
    title: string,
    over: Partial<{
        kind: CloudKind;
        severity: CloudSeverity;
        origin: string;
        count: number;
        floor: boolean;
    }> = {},
) => ({
    kind: 'account' as CloudKind,
    severity: 'medium' as CloudSeverity,
    origin: 'Security Hub',
    count: 1,
    title,
    ...over,
});

describe('cloudGroupKey', () => {
    it('groups a vulnerability by package, anything else by title', () => {
        expect(
            cloudGroupKey('vulnerability', {
                title: 'CVE-2026-1 - zlib',
                package: 'zlib',
            }),
        ).toEqual({
            key: 'vulnerability:zlib',
            advisory: 'CVE-2026-1',
            package: 'zlib',
        });
        // Every advisory of the package lands on the same row.
        expect(
            cloudGroupKey('vulnerability', {
                title: 'GHSA-ab12-cd34 - zlib',
                package: 'zlib',
            }).key,
        ).toBe('vulnerability:zlib');
        // Older findings kept no package: the title after the CVE id names
        // it, the same reading the package marks were keyed by.
        expect(
            cloudGroupKey('vulnerability', { title: 'CVE-2026-2 - zlib' }).key,
        ).toBe('vulnerability:zlib');
        // No package: by title.
        expect(
            cloudGroupKey('vulnerability', {
                title: 'GHSA-ab12-cd34 - handlebars, handlebars and 2 more',
            }).key,
        ).toBe(
            'vulnerability:GHSA-ab12-cd34 - handlebars, handlebars and 2 more',
        );
        // No advisory id: by package too, as the marks were keyed.
        expect(
            cloudGroupKey('vulnerability', {
                title: 'Platform End Of Life',
                package: 'AMAZON_LINUX_2',
            }),
        ).toEqual({
            key: 'vulnerability:AMAZON_LINUX_2',
            package: 'AMAZON_LINUX_2',
        });
        // No package: by title.
        expect(
            cloudGroupKey('vulnerability', { title: 'Platform End Of Life' })
                .key,
        ).toBe('vulnerability:Platform End Of Life');
        expect(
            cloudGroupKey('account', {
                title: 'Secrets Manager secrets should have automatic rotation enabled',
            }).key,
        ).toBe(
            'account:Secrets Manager secrets should have automatic rotation enabled',
        );
        expect(advisoryOf('Versioning is off')).toBeUndefined();
    });
});

describe('cloudOrder and compareCloudGroups', () => {
    it('puts a critical account setting before a critical package on more resources', () => {
        const rows = [
            {
                kind: 'vulnerability' as const,
                title: 'zlib',
                severity: 'critical' as const,
                origin: 'Security Hub',
                count: 40,
            },
            {
                kind: 'account' as const,
                title: 'Hardware MFA should be enabled for the root user',
                severity: 'critical' as const,
                origin: 'Security Hub',
                count: 1,
            },
        ];
        expect(rows.sort(compareCloudGroups).map((r) => r.kind)).toEqual([
            'account',
            'vulnerability',
        ]);
    });

    it('puts attacks, then what Kodus read as open, then the root user, then what Security Hub flags as public, then the rest', () => {
        const groups = [
            group('CVE-2026-1 - zlib', {
                kind: 'vulnerability',
                severity: 'critical',
                count: 77,
            }),
            group('EC2 instances should not have a public IPv4 address'),
            group('Root user has no MFA', {
                origin: 'IAM',
                severity: 'critical',
            }),
            group('Bucket is public', {
                kind: 'exposure',
                origin: 'S3',
                severity: 'critical',
            }),
            group('UnauthorizedAccess:EC2/SSHBruteForce', {
                kind: 'threat',
                origin: 'GuardDuty',
                severity: 'medium',
            }),
            group('Versioning is off', {
                kind: 'hygiene',
                origin: 'S3',
                count: 19,
            }),
        ];
        const ordered = [...groups].sort(compareCloudGroups);
        expect(ordered.map((g) => [g.title, cloudOrder(g).tier])).toEqual([
            ['UnauthorizedAccess:EC2/SSHBruteForce', 0],
            ['Bucket is public', 1],
            ['Root user has no MFA', 2],
            ['EC2 instances should not have a public IPv4 address', 3],
            ['CVE-2026-1 - zlib', 4],
            ['Versioning is off', 4],
        ]);
    });

    it('orders the rest by severity, then by how many resources fail', () => {
        const ordered = [
            group('A', { severity: 'medium', count: 70 }),
            group('B', { severity: 'high', count: 2 }),
            group('C', { severity: 'medium', count: 34 }),
            group('D', { severity: 'critical', count: 1 }),
        ].sort(compareCloudGroups);
        expect(ordered.map((g) => g.title)).toEqual(['D', 'B', 'A', 'C']);
    });

    it('says why in words, and never calls a Security Hub control a confirmed exposure', () => {
        expect(
            cloudOrder(group('Bucket is public', { kind: 'exposure' })).reason,
        ).toBe('Open to anyone on the internet');
        expect(
            cloudOrder(
                group('Lambda function policies should prohibit public access'),
            ).reason,
        ).toBe(
            'Security Hub reports it may be open to the internet. Kodus did not confirm it',
        );
        expect(
            cloudOrder(group('MFA should be enabled for the root user')).tier,
        ).toBe(2);
        // A virtual MFA app fails the hardware control: the root user has
        // MFA, so it is not ordered as an account takeover.
        expect(
            cloudOrder(
                group('Hardware MFA should be enabled for the root user', {
                    severity: 'critical',
                }),
            ),
        ).toEqual({ tier: 4, reason: 'Rated critical by Security Hub' });
        // A guardrail that is off says nothing is public today.
        for (const title of [
            'Block public access settings should be enabled for Amazon EBS snapshots',
            'EC2 VPC Block Public Access settings should block internet gateway traffic',
            'EC2 subnets should not automatically assign public IP addresses',
        ])
            expect(cloudOrder(group(title)).tier).toBe(4);
        expect(
            cloudOrder(
                group('EC2 instances should not have a public IPv4 address'),
            ).tier,
        ).toBe(3);
        expect(
            cloudOrder(group('IAM root user access key should not exist'))
                .reason,
        ).toBe('Root user access key: no policy can limit it');
        expect(
            cloudOrder(
                group('X should be on', {
                    severity: 'critical',
                    count: 77,
                    floor: true,
                }),
            ).reason,
        ).toBe('Rated critical by Security Hub, on at least 77 resources');
        // A bucket whose policy Block Public Access already stops is not open.
        expect(
            cloudOrder(
                group('Public by policy, blocked by Block Public Access', {
                    kind: 'hygiene',
                    origin: 'S3',
                    severity: 'low',
                }),
            ).tier,
        ).toBe(4);
    });
});

describe('counts', () => {
    it('is a floor only for a read that was cut', () => {
        expect(countIsFloor('threats', { threats: { capped: true } })).toBe(
            true,
        );
        expect(
            countIsFloor('threats', { threats: { incomplete: 'error' } }),
        ).toBe(true);
        expect(countIsFloor('threats', { threats: {} })).toBe(false);
        expect(
            countIsFloor('posture', {
                posture: { truncated: false, notRead: 0, leftOut: 3 },
            }),
        ).toBe(true);
        expect(
            countIsFloor('posture', {
                posture: { truncated: false, notRead: 0, leftOut: 0 },
            }),
        ).toBe(false);
        expect(countIsFloor('governance', { threats: { capped: true } })).toBe(
            false,
        );
        expect(countText(77, true)).toBe('at least 77 resources');
        expect(countText(1)).toBe('1 resource');
    });
});

describe('cloudGroupCopy', () => {
    const noOrders = (text: string) => {
        expect(findUnconditionalOrders(text)).toEqual([]);
        for (const sentence of scoreboard.sentences(text))
            expect(scoreboard.destructiveOrders(sentence)).toEqual([]);
    };

    it('orders nothing destructive without a condition, in any step it can give', () => {
        for (const step of cloudCatalogSteps()) noOrders(step);
    });

    it('words a package row by its advisories, with a version only when it holds one', () => {
        const one = cloudGroupCopy({
            kind: 'vulnerability',
            title: 'zlib',
            advisories: [{ id: 'CVE-2026-1', fixedIn: '1.3.2' }],
            package: 'zlib',
            fixText:
                'Remediation is available. Please refer to the Fixed version in the vulnerability details section above.',
            count: 77,
            floor: true,
        });
        expect(one).toEqual({
            meaning:
                'zlib: 1 known vulnerability (CVE-2026-1), found on at least 77 resources.',
            step: 'Upgrade zlib to 1.3.2 or later in the images or hosts listed, then rebuild and redeploy.',
        });
        const many = cloudGroupCopy({
            kind: 'vulnerability',
            title: 'zlib',
            advisories: [
                { id: 'CVE-2026-1', fixedIn: '1.3.2' },
                { id: 'GHSA-ab12-cd34', fixedIn: '1.3.1' },
                { id: 'CVE-2026-3' },
            ],
            package: 'zlib',
            count: 77,
            floor: true,
        });
        expect(many).toEqual({
            meaning:
                'zlib: 3 known vulnerabilities (CVE-2026-1, GHSA-ab12-cd34, CVE-2026-3), found on at least 77 resources.',
            step: 'Upgrade zlib to a version that fixes these, in the images or hosts listed, then rebuild and redeploy. Kodus did not check which version each one runs. Security Hub reports no fixed version for CVE-2026-3.',
        });
        noOrders(many.step);
        const lots = cloudGroupCopy({
            kind: 'vulnerability',
            title: 'zlib',
            advisories: Array.from({ length: 10 }, (_, n) => ({
                id: 'CVE-2026-' + n,
                fixedIn: '2',
            })),
            package: 'zlib',
            count: 2,
        });
        expect(lots.meaning).toBe(
            'zlib: 10 known vulnerabilities (CVE-2026-0, CVE-2026-1, CVE-2026-2, CVE-2026-3, CVE-2026-4, CVE-2026-5, CVE-2026-6, CVE-2026-7 and 2 more), found on 2 resources.',
        );
        const none = cloudGroupCopy({
            kind: 'vulnerability',
            title: 'zlib',
            advisories: [{ id: 'CVE-2026-2' }, { id: 'CVE-2026-4' }],
            package: 'zlib',
            count: 1,
        });
        expect(none.step).toMatch(
            /^Security Hub reports no fixed version of zlib for these advisories\./,
        );
        noOrders(none.step);
    });

    it('words Platform End Of Life by its title, not as a package of advisories', () => {
        const copy = cloudGroupCopy({
            kind: 'vulnerability',
            title: 'Platform End Of Life',
            package: 'AMAZON_LINUX_2',
            count: 3,
        });
        expect(copy.meaning).toBe(
            'The operating system or runtime in these images, functions or hosts no longer gets security fixes.',
        );
    });

    it('never repeats a provider title that names a destructive step, and points to the provider text', () => {
        const copy = cloudGroupCopy({
            kind: 'account',
            title: 'Application load balancer should be configured to drop invalid http headers',
            origin: 'Security Hub',
            fixText: 'Drop the invalid headers.',
            count: 3,
            floor: true,
        });
        expect(copy.meaning).toBe(
            'At least 3 resources fail this Security Hub control. AWS’s own recommendation is below.',
        );
        noOrders(copy.meaning);
        noOrders(copy.step);
    });

    it('guards a destructive text Kodus stored for its own read', () => {
        const copy = cloudGroupCopy({
            kind: 'account',
            title: 'Some future IAM check',
            origin: 'IAM',
            detail: 'Something is wrong',
            fixText: 'Delete the user.',
            count: 1,
        });
        expect(copy.meaning).toBe('Something is wrong.');
        expect(copy.step).toMatch(/^Not checked: /);
    });
});

describe('keepFindings', () => {
    const f = (over: Record<string, unknown> = {}) => ({
        module: 'threats',
        kind: 'vulnerability' as CloudKind,
        severity: 'critical' as CloudSeverity,
        title: 'CVE-2026-1 - zlib',
        package: 'zlib',
        source: 'Security Hub',
        resource: 'image',
        ...over,
    });
    const login = f({
        module: 'network',
        kind: 'exposure',
        severity: 'high',
        title: 'Remote login is open to the whole internet',
        package: undefined,
        source: 'EC2',
    });
    const key = f({
        module: 'access',
        kind: 'account',
        severity: 'medium',
        title: 'Access keys nobody used in 90 days still work',
        package: undefined,
        source: 'IAM',
    });
    const images = Array.from({ length: 80 }, (_, i) =>
        f({ resource: 'image-' + i }),
    );

    it('keeps one of every check before a second of any, most urgent first', () => {
        const { kept, severeLeftOut } = keepFindings(
            [...images, login, key],
            10,
        );
        expect(kept).toHaveLength(10);
        expect(kept.slice(0, 3).map((k) => k.title)).toEqual([
            login.title,
            'CVE-2026-1 - zlib',
            key.title,
        ]);
        expect(severeLeftOut).toEqual(['threats']);
    });

    it('keeps everything that fits, and marks no cut', () => {
        expect(keepFindings([login, key], 10)).toEqual({ kept: [login, key] });
    });

    it('says a severe one was left out, per module', () => {
        const cut = { total: 82, findings: [login, key] };
        const now = { ...cut, severeLeftOut: ['threats'] };
        expect(severeCut(now)).toBe(true);
        expect(severeCut(now, 'threats')).toBe(true);
        expect(severeCut(now, 'network')).toBe(false);
        expect(severeCut({ ...cut, severeLeftOut: [] })).toBe(false);
        // Before the mark, the list was worst first.
        expect(severeCut({ total: 82, findings: [login] })).toBe(true);
        expect(severeCut(cut)).toBe(false);
    });
});
