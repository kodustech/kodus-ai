import { inventory, compareBuckets } from './application-report';
import { checkProfile } from './cloud-profile';

const repo = {
    id: '1',
    platform: 'GITHUB',
    host: 'github.com',
    fullName: 'example/app',
    revision: 'a'.repeat(40),
};
it('excludes earlier build stages, with case-insensitive aliases local to each file', () => {
    const s = inventory(
        repo,
        new Map([
            [
                'Dockerfile',
                'FROM node:24 AS base\nFROM base AS app\nFROM APP\nFROM --platform=linux/amd64 alpine:3.21',
            ],
            ['Dockerfile.dev', 'FROM base'],
        ]),
        new Map(),
    );
    expect(s.resources.map((r) => r.name)).toEqual([
        'node:24',
        'alpine:3.21',
        'base',
    ]);
    // The line of each FROM, so the fix names the line to change.
    expect(s.resources.map((r) => r.line)).toEqual([1, 4, 1]);
    expect(s.partial).toBe(false);
});

it('flattens Kubernetes lists and bounds recursive aliases while keeping siblings', () => {
    const s = inventory(
        repo,
        new Map([
            [
                'list.yaml',
                'apiVersion: v1\nkind: List\nitems:\n  - apiVersion: v1\n    kind: ConfigMap\n    metadata: {name: demo}',
            ],
            ['loop.yaml', '&loop {apiVersion: v1, kind: List, items: [*loop]}'],
            [
                'other.yaml',
                'apiVersion: v1\nkind: Service\nmetadata: {name: other}',
            ],
        ]),
        new Map(),
    );
    expect(s.resources.map((r) => r.name)).toEqual(['demo', 'other']);
    expect(s.partial).toBe(true);
});

it('traces a transitive advisory and correlates S3 across two repositories', () => {
    const app = inventory(
        repo,
        new Map([
            [
                'package-lock.json',
                JSON.stringify({
                    packages: {
                        '': { dependencies: { a: '1' } },
                        'node_modules/a': {
                            version: '1.0.0',
                            dependencies: { b: '2' },
                        },
                        'node_modules/b': { version: '2.0.0' },
                    },
                }),
            ],
            ['Dockerfile', 'FROM node:24'],
            [
                'service.yaml',
                'apiVersion: v1\nkind: Service\nmetadata:\n  name: app',
            ],
            ['Chart.yaml', 'name: example'],
        ]),
        new Map([['b@2.0.0', ['TEST-1']]]),
    );
    expect(app.packages).toMatchObject([
        { parent: 'root', name: 'a' },
        { parent: 'a@1.0.0', name: 'b', advisories: ['TEST-1'] },
    ]);
    expect(app.resources.map((r) => r.kind)).toEqual([
        'image',
        'Service',
        'Helm',
    ]);
    const infra = inventory(
        { ...repo, id: '2', fullName: 'example/infra' },
        new Map([
            [
                'main.tf',
                `
resource "aws_s3_bucket" "example" { bucket = "example-bucket" }
resource "aws_s3_bucket_versioning" "version" {
 bucket = aws_s3_bucket.example.id
 versioning_configuration { status = "Enabled" }
}`,
            ],
        ]),
        new Map(),
    );
    expect(infra.partial).toBe(false);
    for (const [observed, status] of [
        ['Enabled', 'match'],
        ['Suspended', 'drift'],
        ['unknown', 'unknown'],
    ]) {
        expect(
            compareBuckets(
                [app, infra],
                new Map([
                    ['example-bucket', observed],
                    ['other', 'Disabled'],
                ]),
            ),
        ).toMatchObject([{ status }, { status: 'unknown' }]);
    }
});
it('reports broken input without discarding other evidence', () => {
    const s = inventory(
        repo,
        new Map([
            ['broken.tf', 'resource {'],
            [
                'pnpm-lock.yaml',
                'importers:\n  .:\n    dependencies:\n      lib: {version: 1.0.0}\nsnapshots:\n  lib@1.0.0: {}',
            ],
        ]),
        new Map(),
    );
    expect(s.partial).toBe(true);
    expect(s.packages[0]).toMatchObject({
        parent: 'root',
        name: 'lib',
        version: '1.0.0',
    });
});
it('requires a unique profile bound to the exact team and repository', () => {
    const org = { organizationId: 'o', teamId: 't' };
    const previous = process.env.DEEP_SCAN_AWS_PROFILES;
    try {
        process.env.DEEP_SCAN_AWS_PROFILES = JSON.stringify([
            {
                ...org,
                repositoryId: repo.id,
                host: repo.host,
                platform: repo.platform,
                name: 'dev',
                roleArn: 'arn:aws:iam::123456789012:role/test',
                externalId: 'test-external-id',
                region: 'us-east-1',
                buckets: ['demo'],
            },
        ]);
        expect(checkProfile('dev', org, repo, 'u')?.name).toBe('dev');
        expect(() =>
            checkProfile('dev', { ...org, teamId: 'other' }, repo, 'u'),
        ).toThrow();
        expect(() =>
            checkProfile('dev', org, { ...repo, host: 'other' }, 'u'),
        ).toThrow();
        expect(() => checkProfile('dev', org, repo, undefined)).toThrow();
    } finally {
        if (previous === undefined) delete process.env.DEEP_SCAN_AWS_PROFILES;
        else process.env.DEEP_SCAN_AWS_PROFILES = previous;
    }
});

it('keeps Terraform comparisons independent of unrelated package truncation', () => {
    const source = inventory(
        repo,
        new Map([
            [
                'main.tf',
                `resource "aws_s3_bucket_versioning" "version" {
 bucket = "demo"
 versioning_configuration { status = "Enabled" }
}`,
            ],
        ]),
        new Map(),
    );
    const observed = new Map([['demo', 'Suspended']]);
    expect(
        compareBuckets([{ ...source, partial: true }], observed)[0].status,
    ).toBe('drift');
    expect(
        compareBuckets(
            [{ ...source, partial: true, terraformIncomplete: true }],
            observed,
        )[0].status,
    ).toBe('unknown');
});
it('counts npm workspace development and runtime dependencies as direct, excluding installed development dependencies', () => {
    const lock = {
        packages: {
            '': {},
            'packages/web': {
                dependencies: { a: '1' },
                devDependencies: { b: '2' },
            },
            'node_modules/a': { version: '1', devDependencies: { x: '3' } },
            'node_modules/b': { version: '2' },
        },
    };
    const source = inventory(
        repo,
        new Map([['package-lock.json', JSON.stringify(lock)]]),
        new Map(),
    );
    expect(source.packages.map((p) => [p.parent, p.name, p.version])).toEqual([
        ['root', 'a', '1'],
        ['root', 'b', '2'],
    ]);
    expect(source.partial).toBe(false);
});
it('reports invalid cloud configuration without exposing its contents', () => {
    const previous = process.env.DEEP_SCAN_AWS_PROFILES;
    try {
        process.env.DEEP_SCAN_AWS_PROFILES = '[private';
        expect(() =>
            checkProfile(
                'dev',
                { organizationId: 'o', teamId: 't' },
                repo,
                'u',
            ),
        ).toThrow(
            /^AWS environment configuration is invalid\. Contact your administrator\.$/,
        );
    } finally {
        if (previous === undefined) delete process.env.DEEP_SCAN_AWS_PROFILES;
        else process.env.DEEP_SCAN_AWS_PROFILES = previous;
    }
});
it('reads other ecosystems and pinned runtimes, never the owner’s own Go modules', () => {
    const source = inventory(
        repo,
        new Map([
            [
                'api/go.mod',
                [
                    'module github.com/example/app/api',
                    'go 1.22.1',
                    'require (',
                    '\tgolang.org/x/net v0.1.0',
                    '\tgithub.com/example/shared v1.0.0',
                    ')',
                ].join('\n'),
            ],
            ['requirements.txt', 'django==4.2.1\nflask>=2\n'],
            ['.nvmrc', 'v24.1.0\n'],
            ['Dockerfile', 'FROM node:22.3.0-alpine\nFROM golang:1.21.0'],
        ]),
        new Map(),
    );
    expect(
        source.packages.map((p) => [p.ecosystem, p.parent, p.name, p.version]),
    ).toEqual([
        ['Go', 'root', 'golang.org/x/net', '0.1.0'],
        ['PyPI', 'root', 'django', '4.2.1'],
    ]);
    expect(source.runtimes).toEqual([
        { name: 'go', version: '1.22.1', path: 'api/go.mod', line: 2 },
        { name: 'node', version: '24.1.0', path: '.nvmrc', line: 1 },
        { name: 'node', version: '22.3.0', path: 'Dockerfile', line: 1 },
        { name: 'go', version: '1.21.0', path: 'Dockerfile', line: 2 },
    ]);
    // The private module and the unpinned requirement were left out: counted,
    // not a read failure.
    expect(source.uncheckedDeps).toBe(2);
    expect(source.partial).toBe(false);
});

it('counts the Terraform, Dockerfile and compose files it read', () => {
    const s = inventory(
        repo,
        new Map([
            ['infra/main.tf', 'resource "aws_s3_bucket" "a" { bucket = "a" }'],
            ['infra/more.tf', 'resource "aws_s3_bucket" "b" { bucket = "b" }'],
            ['Dockerfile', 'FROM node:24'],
            ['docker-compose.yml', 'services:\n  web:\n    image: nginx:1\n'],
            ['README.md', 'hello'],
        ]),
        new Map(),
    );
    expect(s.terraformFiles).toBe(2);
    expect(s.containerFiles).toBe(2);
    expect(
        inventory(repo, new Map(), new Map()).terraformFiles,
    ).toBeUndefined();
});

it('notes when .github/dependabot.yml lists github-actions', () => {
    const body = (eco: string) =>
        `version: 2\nupdates:\n  - package-ecosystem: ${eco}\n    directory: /\n`;
    const has = (eco: string) =>
        inventory(
            repo,
            new Map([['.github/dependabot.yml', body(eco)]]),
            new Map(),
        ).githubActionsUpdates;
    expect(has('github-actions')).toBe(true);
    expect(has('npm')).toBeUndefined();
});

const lock = (direct: number, transitive: number) =>
    JSON.stringify({
        lockfileVersion: 3,
        packages: {
            '': {
                name: 'app',
                dependencies: Object.fromEntries(
                    Array.from({ length: direct }, (_, i) => [
                        'd' + i,
                        '1.0.0',
                    ]),
                ),
            },
            ...Object.fromEntries(
                Array.from({ length: direct }, (_, i) => [
                    'node_modules/d' + i,
                    {
                        version: '1.0.0',
                        dependencies:
                            i === 0
                                ? Object.fromEntries(
                                      Array.from(
                                          { length: transitive },
                                          (_, j) => ['t' + j, '1.0.0'],
                                      ),
                                  )
                                : undefined,
                    },
                ]),
            ),
            ...Object.fromEntries(
                Array.from({ length: transitive }, (_, j) => [
                    'node_modules/t' + j,
                    { version: '1.0.0' },
                ]),
            ),
        },
    });

describe('what the package cap left out', () => {
    it('counts the transitive packages past 1,500 and keeps every direct one', () => {
        const s = inventory(
            repo,
            new Map([['package-lock.json', lock(10, 1700)]]),
            new Map(),
        );
        expect(s.packages).toHaveLength(1500);
        expect(s.packages.filter((p) => p.parent === 'root')).toHaveLength(10);
        expect(s.packagesCut).toEqual({
            listed: 1500,
            notListed: 210,
            directNotListed: 0,
            invalid: 0,
            lockfilesCut: [],
        });
        expect(s.partial).toBe(true);
        expect(s.partialCauses).toEqual({ packages: true });
    });

    it('never lists a transitive package ahead of a direct one', () => {
        const s = inventory(
            repo,
            new Map([['package-lock.json', lock(1400, 300)]]),
            new Map(),
        );
        expect(s.packages.filter((p) => p.parent === 'root')).toHaveLength(
            1400,
        );
        expect(s.packagesCut).toMatchObject({
            listed: 1500,
            notListed: 200,
            directNotListed: 0,
        });
        const many = inventory(
            repo,
            new Map([['package-lock.json', lock(1600, 0)]]),
            new Map(),
        );
        expect(many.packagesCut).toMatchObject({
            listed: 1500,
            notListed: 100,
            directNotListed: 100,
        });
        expect(many.packages.every((p) => p.parent === 'root')).toBe(true);
    });

    it('names a lockfile the read budget stopped inside', () => {
        // The first lockfile spends the whole 10,000-entry budget.
        const s = inventory(
            repo,
            new Map([
                ['package-lock.json', lock(5, 11000)],
                ['apps/x/package-lock.json', lock(2, 0)],
            ]),
            new Map(),
        );
        expect(s.packagesCut?.lockfilesCut).toEqual([
            'package-lock.json',
            'apps/x/package-lock.json',
        ]);
        expect(s.partialCauses).toEqual({ packages: true });
    });

    it('counts an invalid name apart and leaves a clean list without a cut', () => {
        const bad = JSON.stringify({
            packages: {
                '': { dependencies: { 'bad name': '1.0.0', 'ok': '1.0.0' } },
                'node_modules/bad name': { version: '1.0.0' },
                'node_modules/ok': { version: '1.0.0' },
            },
        });
        const s = inventory(
            repo,
            new Map([['package-lock.json', bad]]),
            new Map(),
        );
        expect(s.packagesCut).toMatchObject({ invalid: 1, notListed: 0 });
        const clean = inventory(
            repo,
            new Map([['package-lock.json', lock(3, 3)]]),
            new Map(),
        );
        expect(clean.packagesCut).toBeUndefined();
        expect(clean.partialCauses).toBeUndefined();
    });

    it('starts every source with the advisory lookup marked as not done', () => {
        expect(inventory(repo, new Map(), new Map()).advisoriesChecked).toBe(
            false,
        );
    });
});

describe('what made the read partial', () => {
    it('names a compose file that does not parse and keeps the container count', () => {
        const files = new Map<string, string>();
        for (let i = 0; i < 33; i++)
            files.set('svc' + i + '/Dockerfile', 'FROM node:24\nUSER app\n');
        files.set('deploy/docker-compose.yml', 'services: [a\n');
        const s = inventory(repo, files, new Map());
        expect(s.containerFiles).toBe(34);
        expect(s.containerUnread).toEqual(['deploy/docker-compose.yml']);
        expect(s.partialCauses).toEqual({ containers: true });
        expect(s.partial).toBe(true);
    });

    it('blames the package list for a cut and not the container read', () => {
        const s = inventory(
            repo,
            new Map([
                ['package-lock.json', lock(1, 1600)],
                ['Dockerfile', 'FROM node:24\n'],
            ]),
            new Map(),
        );
        expect(s.partialCauses).toEqual({ packages: true });
        expect(s.containerFiles).toBe(1);
        expect(s.containerUnread).toBeUndefined();
    });

    it('blames Terraform for a file that does not parse', () => {
        const s = inventory(
            repo,
            new Map([['main.tf', 'resource "x" {']]),
            new Map(),
        );
        expect(s.partialCauses).toEqual({ terraform: true });
        expect(s.terraformIncomplete).toBe(true);
    });
});
