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

it('titles an image item by what is wrong with it, never by the bare reference', () => {
    const queue = fixQueue({
        checks: [
            {
                key: 'image:environment',
                title: 'environment',
                severity: 'medium',
                source: 'Not a stage of this Dockerfile: a build context passed in by the build, or an image from Docker Hub.',
                resources: [{ id: 'kit/Dockerfile:98' }],
            },
            {
                key: 'image:node:24-slim',
                title: 'node:24-slim',
                severity: 'medium',
                source: 'Version tag: the publisher can push it again',
                resources: [{ id: 'Dockerfile:1' }],
            },
        ],
    });
    expect(queue.map((i) => i.title)).toEqual([
        'FROM names no stage of this Dockerfile: environment',
        'Base image not pinned to a digest: node:24-slim',
    ]);
});

it('says where the code uses a package with advisories', () => {
    const pkg = (
        name: string,
        reach?: { status: string; file?: string; line?: number },
    ) => ({
        name,
        version: '1.0.0',
        urgency: 'now',
        advisories: [{ severity: 'high' }],
        ...(reach ? { reach } : {}),
    });
    const queue = fixQueue({
        packages: [
            pkg('a', { status: 'called', file: 'b.go', line: 3 }),
            pkg('b', { status: 'imported', file: 'src/x.ts', line: 1 }),
            pkg('c', { status: 'unused' }),
            pkg('d'),
        ],
    });
    expect(queue.map((i) => i.where)).toEqual([
        'Called in b.go:3',
        'Imported in src/x.ts:1',
        'Not imported by the code (it may still run as a tool)',
        undefined,
    ]);
});
