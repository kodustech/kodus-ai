import { fixedSince, fixQueue } from './fix-queue';

it('puts every area in one order: severity, then how sure, then area', () => {
    const queue = fixQueue({
        findings: [
            {
                uuid: 'a',
                title: 'IDOR on invoices',
                severity: 'high',
                status: 'open',
                filePath: 'src/invoices.ts',
                owner: '@team-billing',
            },
            {
                uuid: 'b',
                title: 'Fixed one',
                severity: 'critical',
                status: 'resolved',
            },
        ],
        checks: [
            {
                key: 'secret:repository-secret',
                title: 'Credential written in the repository',
                severity: 'critical',
                resources: [{ id: 'src/config.ts:3' }, { id: 'README.md:9' }],
            },
            {
                key: 'image:node',
                title: 'node',
                severity: 'high',
                resources: [],
            },
        ],
        packages: [
            {
                name: 'django',
                version: '4.2.1',
                ecosystem: 'PyPI',
                urgency: 'now',
                advisories: [{ severity: 'high' }],
            },
            {
                name: 'jest',
                version: '1.0.0',
                urgency: 'later',
                advisories: [{ severity: 'low' }],
            },
        ],
        cloud: [
            {
                title: 'Public bucket',
                findings: [{ severity: 'medium' }, { severity: 'high' }],
            },
        ],
    });
    expect(queue.map((i) => [i.area, i.severity, i.sure, i.where])).toEqual([
        ['repository', 'critical', 'checked', 'src/config.ts:3 +1'],
        ['code', 'high', 'confirmed', 'src/invoices.ts'],
        ['repository', 'high', 'checked', undefined],
        ['cloud', 'high', 'checked', undefined],
        ['dependency', 'high', 'reported', undefined],
    ]);
    expect(queue[1].owner).toBe('@team-billing');
    expect(queue[4].key).toBe('package:PyPI:django@4.2.1');
});

it('says what the latest scan no longer lists', () => {
    expect(fixedSince(['a', 'b', 'b'], ['b', 'c'])).toEqual(['a']);
});
