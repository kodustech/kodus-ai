import { resourceUsage, USAGE_RESOURCES } from './resource-usage';
import type { AccountSummary } from '../domain/application-report';

const accounts = (resources: string[]): AccountSummary[] => [
    {
        connectionId: 'c_' + 'a'.repeat(32),
        name: 'Prod',
        status: 'read',
        total: resources.length,
        findings: resources.map((resource) => ({
            severity: 'critical',
            title: 'Bucket is public',
            resource,
            source: 'S3',
        })),
    },
];

it('finds where the code names a resource, quoted, outside Terraform, with secrets redacted', async () => {
    const run = jest.fn(async () => ({
        stdout: 'src/upload.ts:42:  s3.put("acme-uploads") // AKIA2E0A8F3B244C9986\n',
    }));
    const list = accounts(['acme-uploads']);
    await resourceUsage({ run, repoDir: '/repo' } as never, list);
    const [command] = run.mock.calls[0] as unknown as [string];
    expect(command).toContain("-e 'acme-uploads'");
    expect(command).toContain("':!*.tf'");
    const [place] = list[0].findings[0].usedIn!;
    expect(place).toMatchObject({ file: 'src/upload.ts', line: 42 });
    expect(place.text).not.toContain('AKIA2E0A8F3B244C9986');
});

it('never runs a lookup for a name a shell or git could misread, and caps the lookups', async () => {
    const run = jest.fn(async () => ({ stdout: '' }));
    await resourceUsage(
        { run, repoDir: '/repo' } as never,
        accounts([
            "x'; rm -rf / #",
            '--output=/tmp/x',
            'arn:aws:s3:::bucket',
            ...Array.from({ length: 30 }, (_, i) => 'bucket-name-' + i),
        ]),
    );
    expect(run).toHaveBeenCalledTimes(USAGE_RESOURCES);
    for (const [command] of run.mock.calls as unknown as [string][])
        expect(command).toMatch(/-e 'bucket-name-\d+'/);
});

it('finds where the code names each bucket of a grouped row', async () => {
    const run = jest.fn(async (command: string) => ({
        stdout: command.includes("'acme-assets'")
            ? 'src/assets.ts:7:  bucket("acme-assets")\n'
            : '',
    }));
    const list = accounts(['acme-assets', 'acme-logs-2']);
    list[0].findings = [
        {
            severity: 'medium',
            kind: 'hygiene',
            title: 'Versioning is off',
            resource: '2 buckets',
            resources: ['acme-assets', 'acme-logs-2'],
            source: 'S3',
        },
    ];
    await resourceUsage({ run, repoDir: '/repo' } as never, list);
    expect(list[0].findings[0].usedIn).toEqual([
        expect.objectContaining({ file: 'src/assets.ts', line: 7 }),
    ]);
});

it('keeps no line of a credential file, and still shows the code that names the resource', async () => {
    const run = jest.fn(async () => ({
        stdout:
            '.env:3:UPLOADS=acme-uploads PASSWORD=hunter2hunter2\n' +
            '.npmrc:1://registry/acme-uploads/:_authToken=abc\n' +
            'src/upload.ts:42:s3.put("acme-uploads")\n',
    }));
    const list = accounts(['acme-uploads']);
    await resourceUsage({ run, repoDir: '/repo' } as never, list);
    expect(list[0].findings[0].usedIn?.map((p) => p.file)).toEqual([
        'src/upload.ts',
    ]);
});
