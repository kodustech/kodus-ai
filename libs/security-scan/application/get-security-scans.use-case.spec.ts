import {
    GetSecurityScansUseCase,
    scanReadParts,
} from './get-security-scans.use-case';

const id = '507f1f77bcf86cd799439011';
const repository = { id: '123', platform: 'GITHUB', host: 'github.com' };
const config = (platform = 'GITHUB', host = 'github.com') => ({
    integration: { platform },
    configValue: [{ id: '123', http_url: `https://${host}/acme/repo` }],
});
function setup(configs = [config()]) {
    const scans = {
        failStale: jest.fn(),
        findRecent: jest.fn(async () => []),
        findById: jest.fn(async () => ({ organizationId: 'org', repository })),
    };
    const integrations = {
        findByOrganizationAndConfigKey: jest.fn(async () => configs),
    };
    return {
        scans,
        integrations,
        useCase: new GetSecurityScansUseCase(scans as any, integrations as any),
    };
}

describe('scan read scope', () => {
    it('filters by the full identity of an unambiguous assigned repository', async () => {
        const { useCase, scans } = setup();
        await useCase.list('org', ['123']);
        expect(scans.findRecent).toHaveBeenCalledWith('org', [repository], 20);
        await expect(useCase.get('org', id, ['123'])).resolves.toMatchObject({
            repository,
        });
    });
    it.each([
        [config(), config('GITLAB', 'gitlab.com')],
        [config('GITLAB', 'gitlab.a.io'), config('GITLAB', 'gitlab.b.io')],
        [config(), { ...config(), configValue: [{ id: '123' }] }],
    ])(
        'never treats an ambiguous legacy permission id as permission on another instance',
        async (...configs) => {
            const { useCase, scans } = setup(configs as any);
            await useCase.list('org', ['123']);
            expect(scans.findRecent).toHaveBeenCalledWith('org', [], 20);
            await expect(useCase.get('org', id, ['123'])).rejects.toThrow(
                'Security scan not found',
            );
        },
    );
    it('keeps organization-wide access without resolving legacy repository ids', async () => {
        const { useCase, integrations, scans } = setup();
        await useCase.list('org', undefined);
        expect(
            integrations.findByOrganizationAndConfigKey,
        ).not.toHaveBeenCalled();
        expect(scans.findRecent).toHaveBeenCalledWith('org', undefined, 20);
    });

    it('finds a scan on the granted instance, and anywhere with an organization-wide scope', async () => {
        const { useCase } = setup();
        await expect(useCase.get('org', id, ['123'])).resolves.toMatchObject({
            repository,
        });
        await expect(useCase.get('org', id, undefined)).resolves.toMatchObject({
            repository,
        });
    });

    it('does not find the same id on another instance', async () => {
        const { useCase, scans } = setup();
        scans.findById.mockResolvedValue({
            organizationId: 'org',
            repository: { id: '123', platform: 'GITLAB', host: 'gitlab.com' },
        });
        await expect(useCase.get('org', id, ['123'])).rejects.toThrow(
            'Security scan not found',
        );
    });

    it('does not find the same id and platform on another host', async () => {
        const { useCase } = setup([config('GITHUB', 'github.enterprise')]);
        await expect(useCase.get('org', id, ['123'])).rejects.toThrow(
            'Security scan not found',
        );
    });
});

it('checks both repositories for joint evidence on detail and listing', async () => {
    const { useCase, scans } = setup();
    const linked = { ...repository, id: 'other' };
    const record = {
        organizationId: 'org',
        repository,
        contractReport: {
            partial: false,
            repositoriesReviewed: 1,
            serviceLinks: [
                {
                    kind: 'OpenAPI',
                    from: { repository },
                    to: { repository: linked },
                },
            ],
        },
    };
    scans.findById.mockResolvedValue(record);
    scans.findRecent.mockResolvedValue([record]);
    for (const result of [
        await useCase.get('org', id, undefined, ['123']),
        ...(await useCase.list('org', undefined, 20, ['123'])),
    ]) {
        expect(result.contractReport).toMatchObject({
            partial: true,
            serviceLinks: [],
        });
        expect(JSON.stringify(result)).not.toContain('"other"');
    }
    await expect(
        useCase.get('org', id, undefined, null),
    ).resolves.toMatchObject(record);
});

it('drops what a scan stored from a check that no longer runs', async () => {
    const { useCase, scans } = setup();
    scans.findById.mockResolvedValue({
        organizationId: 'org',
        repository,
        contractReport: {
            partial: false,
            serviceLinks: [],
            findings: [
                {
                    publisher: { repository },
                    subscriber: { repository },
                },
            ],
        },
    });
    const scan = await useCase.get('org', id, undefined, null);
    expect(scan.contractReport).toEqual({
        partial: false,
        serviceLinks: [],
        repositoriesReviewed: undefined,
    });
});

describe('linked evidence after a permission change', () => {
    const linked = { ...repository, id: '456' };
    function savedReport(partial = false) {
        const { useCase, scans } = setup([
            {
                ...config(),
                configValue: [repository, linked].map(({ id }) => ({
                    id,
                    http_url: 'https://github.com/acme/' + id,
                })),
            },
        ]);
        const record = {
            organizationId: 'org',
            repository,
            contractReport: {
                partial,
                repositoriesReviewed: 2,
                serviceLinks: [
                    {
                        kind: 'OpenAPI',
                        from: { repository: linked },
                        to: { repository },
                    },
                ],
            },
        };
        scans.findById.mockResolvedValue(record);
        scans.findRecent.mockResolvedValue([record] as any);
        return useCase;
    }

    it.each([
        { scan: ['123'], issues: ['123', '456'], count: 0 },
        { scan: ['123', '456'], issues: ['123'], count: 0 },
        { scan: ['123', '456'], issues: ['123', '456'], count: 1 },
    ])(
        'applies scan and issue permissions to both endpoints ($scan, $issues)',
        async ({ scan, issues, count }) => {
            const service = savedReport();
            const records = [
                await service.get('org', id, scan, issues),
                ...(await service.list('org', scan, 20, issues)),
            ];
            for (const record of records) {
                expect(record.contractReport?.serviceLinks).toHaveLength(count);
                expect(record.contractReport?.partial).toBe(count === 0);
                if (!count)
                    expect(JSON.stringify(record)).not.toContain('"456"');
            }
        },
    );

    it('hides the report without issue access to the origin and preserves a partial run after a grant', async () => {
        const service = savedReport(true);
        await expect(
            service.get('org', id, undefined, ['456']),
        ).resolves.not.toHaveProperty('contractReport');
        await expect(
            service.get('org', id, undefined, null),
        ).resolves.toMatchObject({ contractReport: { partial: true } });
        await expect(service.get('org', id, ['456'], null)).rejects.toThrow(
            'Security scan not found',
        );
        await expect(
            service.get('other-org', id, undefined, null),
        ).rejects.toThrow('Security scan not found');
    });
});

it('withholds joint application evidence after access to a linked source is revoked', async () => {
    const { scans, useCase } = setup();
    const applicationReport = {
        sources: [{ repository }, { repository: { ...repository, id: '456' } }],
    };
    const record = {
        organizationId: 'org',
        repository,
        contextProfile: 'repository',
        applicationReport,
    };
    scans.findById.mockResolvedValue(record);
    expect(
        (await useCase.get('org', id, undefined, null)).applicationReport,
    ).toBe(applicationReport);
    expect(
        (await useCase.get('org', id, ['123'], null)).applicationReport,
    ).toBeUndefined();
    expect(
        (await useCase.get('org', id, undefined, ['123'])).applicationReport,
    ).toBeUndefined();
});
it('withholds cloud evidence even when both restricted grants include the repository', async () => {
    const { scans, useCase } = setup();
    const applicationReport = {
        sources: [],
        buckets: [{ name: 'private-bucket' }],
    };
    const record = {
        organizationId: 'org',
        repository,
        contextProfile: 'dev',
        applicationReport,
    };
    scans.findById.mockResolvedValue(record);
    expect(
        (await useCase.get('org', id, ['123'], null)).applicationReport,
    ).toBeUndefined();
    expect(
        (await useCase.get('org', id, undefined, ['123'])).applicationReport,
    ).toBeUndefined();
    expect(
        (await useCase.get('org', id, undefined, null)).applicationReport,
    ).toEqual(applicationReport);
});

it('protects instructions and derived text on both list and detail without issue access', async () => {
    const { useCase, scans } = setup();
    const record = {
        organizationId: 'org',
        repository,
        customInstructions: 'Topic',
        instructionReview: { summary: 'Summary', limitations: 'Limited' },
    };
    scans.findRecent.mockResolvedValue([record] as never);
    scans.findById.mockResolvedValue(record);
    expect(await useCase.list('org', undefined, 20, null)).toEqual([record]);
    expect(await useCase.list('org', undefined)).toEqual([
        { organizationId: 'org', repository },
    ]);
    expect(await useCase.get('org', id, undefined)).toEqual({
        organizationId: 'org',
        repository,
    });
});

it('hides linked policy summaries and citations on list and detail after access narrows', async () => {
    const { useCase, scans } = setup();
    const record = {
        organizationId: 'org',
        repository,
        includeLinkedRepositories: true,
        businessPolicies: ['Retention'],
        instructionReview: {
            summary: 'Private',
            limitations: 'Partial',
            sources: ['private/repo'],
        },
    };
    scans.findRecent.mockResolvedValue([record] as never);
    scans.findById.mockResolvedValue(record);
    for (const value of [
        ...(await useCase.list('org', undefined, 20, ['123'])),
        await useCase.get('org', id, ['123'], null),
    ]) {
        expect(value.instructionReview).toBeUndefined();
        expect(value.businessPolicies).toBeUndefined();
    }
});

describe('cloud progress of a running scan', () => {
    const running = {
        uuid: id,
        status: 'running',
        organizationId: 'org',
        repository,
        cloudProgress: [
            { connectionId: 'c_1', name: 'Prod', status: 'failed', at: 'now' },
        ],
    };
    it('names the account to who manages plugins and to nobody else', async () => {
        const { useCase, scans } = setup();
        scans.findRecent.mockResolvedValue([running] as any);
        const [seen] = await useCase.list('org', undefined, 20, [], {
            cloudAccounts: true,
        });
        expect(seen.cloudProgress).toHaveLength(1);
        const [hidden] = await useCase.list('org', undefined, 20, []);
        expect(JSON.stringify(hidden)).not.toContain('Prod');
        scans.findById.mockResolvedValue(running as any);
        const detail = await useCase.get('org', id, undefined, []);
        expect(JSON.stringify(detail)).not.toContain('Prod');
    });
});

describe('repository checks', () => {
    const scan = (uuid: string, status: string, repo = repository) => ({
        uuid,
        status,
        organizationId: 'org',
        repository: { ...repo, name: 'repo', fullName: 'acme/repo' },
        contextProfile: 'repository',
    });
    const report = {
        partial: false,
        sources: [
            {
                repository: { fullName: 'acme/repo' },
                packages: [],
                resources: [
                    {
                        kind: 'image',
                        name: 'node',
                        path: 'Dockerfile',
                        line: 1,
                    },
                ],
                agentRisks: [
                    {
                        rule: 'mcp-unpinned',
                        severity: 'medium',
                        path: '.mcp.json',
                        line: 2,
                    },
                ],
            },
        ],
    };

    it("reads the latest finished scan of each repository, through get's rules", async () => {
        const { scans, useCase } = setup();
        const finished = '507f1f77bcf86cd799439012';
        scans.findRecent.mockResolvedValue([
            scan('507f1f77bcf86cd799439013', 'running'),
            scan(finished, 'completed'),
            scan('507f1f77bcf86cd799439014', 'completed'),
        ] as any);
        (scans.findById as jest.Mock).mockImplementation(
            async (uuid: string) =>
                ({
                    ...scan(uuid, 'completed'),
                    applicationReport: report,
                }) as any,
        );
        const [only, ...rest] = await useCase.checks('org', undefined, null);
        expect(rest).toEqual([]);
        expect(scans.findById).toHaveBeenCalledWith(finished);
        expect(only.issues.map((i) => i.key)).toEqual([
            'image:node',
            'agent:mcp-unpinned',
        ]);
        expect(only.prompt).toMatch(/^Fix these 2 security issues/);
    });

    it('narrows to one repository and to the keys asked', async () => {
        const { scans, useCase } = setup();
        scans.findRecent.mockResolvedValue([scan(id, 'completed')] as any);
        scans.findById.mockResolvedValue({
            ...scan(id, 'completed'),
            applicationReport: report,
        } as any);
        expect(
            await useCase.checks('org', undefined, null, {
                repository: 'acme/other',
            }),
        ).toEqual([]);
        const [one] = await useCase.checks('org', undefined, null, {
            repository: 'ACME/repo',
            keys: ['agent:mcp-unpinned'],
        });
        expect(one.issues.map((i) => i.key)).toEqual(['agent:mcp-unpinned']);
    });

    it('answers an id with that repository, never one named like it', async () => {
        const { scans, useCase } = setup();
        const other = '507f1f77bcf86cd799439015';
        const named = scan(other, 'completed') as any;
        const asked = scan(id, 'completed') as any;
        named.repository = {
            ...named.repository,
            id: '999',
            name: String(asked.repository.id),
        };
        scans.findRecent.mockResolvedValue([named, asked]);
        (scans.findById as jest.Mock).mockImplementation(
            async (uuid: string) => ({
                ...(uuid === other ? named : asked),
                applicationReport: report,
            }),
        );
        await useCase.checks('org', undefined, null, {
            repository: String(asked.repository.id),
        });
        expect(
            (scans.findById as jest.Mock).mock.calls.map(([uuid]) => uuid),
        ).toEqual([id]);
    });

    it('shows nothing of a report the caller may not read', async () => {
        const { scans, useCase } = setup();
        scans.findRecent.mockResolvedValue([scan(id, 'completed')] as any);
        scans.findById.mockResolvedValue({
            ...scan(id, 'completed'),
            contextProfile: 'organization',
            applicationReport: report,
        } as any);
        expect(await useCase.checks('org', ['123'], null)).toEqual([]);
    });

    it('hides one accepted place and keeps the other secrets', async () => {
        const accepted = {
            activeKeys: jest.fn(
                async () =>
                    new Set([
                        'place:secret:repository-secret:a.env#AWS access key',
                    ]),
            ),
        };
        const scans = {
            failStale: jest.fn(),
            findRecent: jest.fn(async () => [scan(id, 'completed')]),
            findById: jest.fn(async () => ({
                ...scan(id, 'completed'),
                applicationReport: {
                    partial: false,
                    sources: [
                        {
                            repository: { fullName: 'acme/repo' },
                            resources: [],
                            secretRisks: ['a.env', 'b.ts'].map((path) => ({
                                rule: 'repository-secret',
                                severity: 'high',
                                path,
                                line: 1,
                                facts: ['AWS access key'],
                            })),
                        },
                    ],
                },
            })),
        };
        const useCase = new GetSecurityScansUseCase(
            scans as any,
            {
                findByOrganizationAndConfigKey: jest.fn(async () => [config()]),
            } as any,
            accepted as any,
        );
        const [only] = await useCase.checks('org', undefined, null);
        expect(only.issues[0].resources.map((r) => r.id)).toEqual(['b.ts:1']);
        expect(only.accepted).toBe(1);
        expect(only.prompt).not.toContain('a.env');
    });

    it('skips a newer scan that did not read the infrastructure', async () => {
        const { scans, useCase } = setup();
        const older = '507f1f77bcf86cd799439015';
        scans.findRecent.mockResolvedValue([
            {
                ...scan('507f1f77bcf86cd799439016', 'completed'),
                analyses: ['supply'],
            },
            {
                ...scan(older, 'completed'),
                analyses: ['supply', 'infrastructure'],
            },
        ] as any);
        scans.findById.mockResolvedValue({
            ...scan(older, 'completed'),
            applicationReport: report,
        } as any);
        const [only] = await useCase.checks('org', undefined, null);
        expect(scans.findById).toHaveBeenCalledWith(older);
        expect(only.issues).toHaveLength(2);
    });
});

describe('cloud account findings on a scan', () => {
    const chain = (title: string, kind: string) => ({
        title,
        story: 's',
        impact: 'i',
        breakingFix: 'f',
        severity: 'high',
        rationale: 'r',
        evidence: [
            { id: 'F0', kind: 'code', label: 'x' },
            { id: kind[0].toUpperCase() + '0', kind, label: 'y' },
        ],
    });
    const scanWithAccount = () => ({
        organizationId: 'org',
        repository,
        contextProfile: 'c_' + 'a'.repeat(32),
        instructionReview: {
            summary: 'Policy 1 broken by the public uploads bucket',
            limitations: 'Sample',
        },
        applicationReport: {
            sources: [],
            buckets: [],
            partial: false,
            catalog: false,
            review: { cloud: 'The uploads bucket is public', supply: 'ok' },
            cloudPriorities: [
                {
                    title: 'Public uploads bucket',
                    why: 'Customer files',
                    impact: 'Anyone reads them',
                    fix: 'Block public access',
                    findings: [],
                },
            ],
            attackChains: [
                chain('Public bucket read through upload route', 'cloud'),
                chain('Leaked key used by the export job', 'secret'),
            ],
            uncheckedChains: ['Prod bucket feeds the export job'],
            chainsSkipped: 'budget',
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
                        },
                    ],
                },
            ],
        },
    });

    it('are left out, with the review written from them, for a reader who cannot see the account check', async () => {
        const { useCase, scans } = setup();
        scans.findById.mockResolvedValue(scanWithAccount() as never);
        const scan = await useCase.get('org', id, undefined, null);
        expect(scan.applicationReport?.accounts).toBeUndefined();
        expect(scan.applicationReport?.cloudPriorities).toBeUndefined();
        expect(scan.instructionReview).toBeUndefined();
        expect(scan.applicationReport?.review).toEqual({ supply: 'ok' });
        // Every chain: one that cites only code may still name the account.
        expect(scan.applicationReport?.attackChains).toBeUndefined();
        expect(scan.applicationReport?.uncheckedChains).toBeUndefined();
        expect(scan.applicationReport?.chainsSkipped).toBeUndefined();
    });

    it('are shown to who may see the account check', async () => {
        const { useCase, scans } = setup();
        scans.findById.mockResolvedValue(scanWithAccount() as never);
        const scan = await useCase.get('org', id, undefined, null, {
            cloudAccounts: true,
        });
        expect(scan.applicationReport?.accounts?.[0].findings).toHaveLength(1);
        expect(scan.applicationReport?.review?.cloud).toMatch(/public/);
        expect(scan.applicationReport?.cloudPriorities).toHaveLength(1);
        expect(scan.applicationReport?.attackChains).toHaveLength(2);
        expect(scan.instructionReview).toBeDefined();
    });

    it('leave out what the account said about a leaked key for a reader who cannot see the account check', async () => {
        const withKey = () => {
            const scan = scanWithAccount();
            return {
                ...scan,
                applicationReport: {
                    ...scan.applicationReport,
                    sources: [
                        {
                            repository,
                            resources: [],
                            partial: false,
                            secretRisks: [
                                {
                                    rule: 'repository-secret',
                                    severity: 'high',
                                    path: 'src/config.ts',
                                    line: 12,
                                    facts: ['AWS access key'],
                                    hint: 'AKIA…M4PL',
                                    key: {
                                        connectionId: 'c_' + 'a'.repeat(32),
                                        environment: 'Prod',
                                        state: 'active',
                                        owner: 'deploy-bot',
                                        lastUsed: '2026-12-16',
                                    },
                                },
                            ],
                        },
                    ],
                },
            };
        };
        const { useCase, scans } = setup();
        scans.findById.mockResolvedValue(withKey() as never);
        const hidden = await useCase.get('org', id, undefined, null);
        const [risk] = hidden.applicationReport!.sources[0].secretRisks!;
        expect(risk.key).toBeUndefined();
        // Where the key is written stays: the reader can read the file.
        expect(risk).toMatchObject({
            path: 'src/config.ts',
            hint: 'AKIA…M4PL',
        });
        expect(JSON.stringify(hidden)).not.toContain('deploy-bot');

        scans.findById.mockResolvedValue(withKey() as never);
        const shown = await useCase.get('org', id, undefined, null, {
            cloudAccounts: true,
        });
        expect(
            shown.applicationReport!.sources[0].secretRisks![0].key,
        ).toMatchObject({ state: 'active', owner: 'deploy-bot' });
    });

    it('leave the policy review out of the list for a reader who cannot see the account check', async () => {
        const { useCase, scans } = setup();
        const { applicationReport: _report, ...listed } = scanWithAccount();
        scans.findRecent.mockResolvedValue([
            { ...listed, analyses: ['cloud'] },
        ] as never);
        const [hidden] = await useCase.list('org', undefined, 20, null);
        expect(hidden.instructionReview).toBeUndefined();
        const [shown] = await useCase.list('org', undefined, 20, null, {
            cloudAccounts: true,
        });
        expect(shown.instructionReview).toBeDefined();
    });
});

describe('hasReport', () => {
    const scan = (over: Record<string, unknown> = {}) => ({
        organizationId: 'org',
        repository,
        contextProfile: 'dev',
        ...over,
    });
    it('tells a stripped report from a missing one without carrying its content', async () => {
        const { scans, useCase } = setup();
        const applicationReport = {
            sources: [],
            buckets: [{ name: 'private-bucket' }],
        };
        scans.findById.mockResolvedValue(scan({ applicationReport }) as any);
        const hidden = await useCase.get('org', id, ['123'], null);
        expect(hidden.applicationReport).toBeUndefined();
        expect(hidden.hasReport).toBe(true);
        expect(JSON.stringify(hidden)).not.toContain('private-bucket');

        scans.findById.mockResolvedValue(
            scan({ instructionReview: {} }) as any,
        );
        expect(
            (await useCase.get('org', id, ['123'], null)).hasReport,
        ).toBeUndefined();
    });
    it('keeps what the list marked, since the list never loads the report', async () => {
        const { scans, useCase } = setup();
        scans.findRecent.mockResolvedValue([
            scan({ hasReport: true, customInstructions: 'x' }),
            scan({ customInstructions: 'x' }),
        ] as any);
        const [withReport, without] = await useCase.list(
            'org',
            undefined,
            20,
            null,
        );
        expect(withReport.hasReport).toBe(true);
        expect(without.hasReport).toBeUndefined();
    });
});

it('shows a reader limited to some repositories the data record of this one only', async () => {
    const { useCase, scans } = setup();
    const manifest = {
        provider: 'api.example.test',
        model: 'm',
        paths: [
            { path: 'src/a.ts', bytes: 5, reads: 1, via: ['tool'] },
            {
                path: 'api.yaml',
                repo: 'acme/other',
                bytes: 5,
                reads: 1,
                via: ['derived'],
            },
        ],
        refused: [
            { path: '.npmrc', repo: 'acme/other', count: 1 },
            { path: '.env', count: 1 },
        ],
        totals: {
            pathsSent: 2,
            bytesSent: 10,
            refusedCount: 2,
            unattributedBytes: 0,
            promptInputTokens: 0,
        },
    };
    scans.findById.mockResolvedValue({
        organizationId: 'org',
        repository,
        dataManifest: manifest,
    } as any);
    const limited = await useCase.get('org', id, ['123']);
    expect(limited.dataManifest?.paths.map((p) => p.path)).toEqual([
        'src/a.ts',
    ]);
    expect(limited.dataManifest?.refused.map((p) => p.path)).toEqual(['.env']);
    expect(JSON.stringify(limited)).not.toContain('acme/other');
    // Organization-wide readers see all of it.
    const all = await useCase.get('org', id, undefined, null);
    expect(all.dataManifest).toEqual(manifest);
});

describe('repository checks paging', () => {
    const many = (n: number) =>
        Array.from({ length: n }, (_, i) => ({
            uuid: '507f1f77bcf86cd7994390' + String(10 + i),
            status: 'completed',
            organizationId: 'org',
            repository: {
                ...repository,
                id: 'r' + i,
                name: 'r' + i,
                fullName: 'acme/r' + i,
            },
            contextProfile: 'repository',
        }));
    const report = {
        partial: false,
        sources: [
            {
                repository: { fullName: 'acme/r' },
                packages: [],
                resources: [
                    {
                        kind: 'image',
                        name: 'node',
                        path: 'Dockerfile',
                        line: 1,
                    },
                ],
            },
        ],
    };
    const prepare = () => {
        const { scans, useCase } = setup();
        scans.findRecent.mockResolvedValue(many(25) as any);
        (scans.findById as jest.Mock).mockImplementation(
            async (uuid: string) =>
                ({
                    ...many(25).find((m) => m.uuid === uuid),
                    applicationReport: report,
                }) as any,
        );
        return useCase;
    };
    it('keeps the plain 20-item array without the envelope', async () => {
        const out = await prepare().checks('org', undefined, null);
        expect(Array.isArray(out)).toBe(true);
        expect(out).toHaveLength(20);
    });
    it('answers 20 of 25 with the envelope and the rest at offset 20', async () => {
        const useCase = prepare();
        const first = await useCase.checks('org', undefined, null, {}, true);
        expect(first.total).toBe(25);
        expect(first.repositories).toHaveLength(20);
        const rest = await useCase.checks(
            'org',
            undefined,
            null,
            { offset: 20 },
            true,
        );
        expect(rest.repositories).toHaveLength(5);
        expect(rest.total).toBe(25);
        const capped = await useCase.checks(
            'org',
            undefined,
            null,
            { limit: 500 },
            true,
        );
        expect(capped.repositories).toHaveLength(25);
    });
});

it('marks a stored source that never recorded the advisory lookup as not checked, unless a catalog answers', async () => {
    const { scans, useCase } = setup();
    const record = (catalog: boolean, checked?: boolean) => ({
        organizationId: 'org',
        repository,
        contextProfile: 'repository',
        applicationReport: {
            catalog,
            sources: [
                {
                    repository,
                    packages: [],
                    ...(checked ? { advisoriesChecked: true } : {}),
                },
            ],
        },
    });
    scans.findById.mockResolvedValue(record(false));
    expect(
        (await useCase.get('org', id, undefined, null)).applicationReport
            ?.sources[0].advisoriesChecked,
    ).toBe(false);
    scans.findById.mockResolvedValue(record(false, true));
    expect(
        (await useCase.get('org', id, undefined, null)).applicationReport
            ?.sources[0].advisoriesChecked,
    ).toBe(true);
    scans.findById.mockResolvedValue(record(true));
    expect(
        (await useCase.get('org', id, undefined, null)).applicationReport
            ?.sources[0].advisoriesChecked,
    ).toBeUndefined();
});

describe('report-only read', () => {
    const whole = () => ({
        organizationId: 'org',
        repository,
        units: [{ id: 'u1' }],
        progress: [{ unitId: 'u1' }],
        dataManifest: { paths: [], refused: [] },
        contextProfile: 'repository',
        applicationReport: { sources: [] },
        refutedFindings: [{ title: 'r' }],
    });

    it('leaves out the working state and the manifest, keeping the report', async () => {
        const { useCase, scans } = setup();
        scans.findById.mockResolvedValue(whole() as any);
        const scan = await useCase.getReport('org', id, ['123'], null);
        expect(scans.findById).toHaveBeenCalledWith(id, { reportOnly: true });
        expect(scan.applicationReport).toEqual({ sources: [] });
        expect(scan).toHaveProperty('refutedFindings');
        expect(scan).not.toHaveProperty('units');
        expect(scan).not.toHaveProperty('progress');
        expect(scan).not.toHaveProperty('dataManifest');
    });

    it('reads the whole scan without it, as before', async () => {
        const { useCase, scans } = setup();
        scans.findById.mockResolvedValue(whole() as any);
        const scan = await useCase.get('org', id, ['123'], null);
        expect(scans.findById).toHaveBeenCalledWith(id);
        expect(scan).toMatchObject({
            units: [{ id: 'u1' }],
            progress: [{ unitId: 'u1' }],
            dataManifest: { paths: [], refused: [] },
        });
    });

    it("still answers another organization's scan as not found", async () => {
        const { useCase, scans } = setup();
        scans.findById.mockResolvedValue({
            ...whole(),
            organizationId: 'other',
        } as any);
        await expect(useCase.getReport('org', id, undefined)).rejects.toThrow(
            'Security scan not found.',
        );
    });

    it.each([
        'report',
        'REPORT',
        'units',
        '{"units":1}',
        ['report'],
        { units: 1 },
        undefined,
    ])('reads parts=%p as report only when it is exactly "report"', (v) => {
        expect(scanReadParts(v)).toBe(v === 'report' ? 'report' : undefined);
    });
});

describe("scans of the team's cloud accounts", () => {
    const cloudScan = {
        organizationId: 'org',
        repository: { id: 'cloud-t', platform: 'cloud', host: 'cloud' },
        analyses: ['cloud'],
        contextProfile: 'c_' + 'a'.repeat(32),
        applicationReport: { sources: [], buckets: [], accounts: [{}] },
    };
    it('are found only by who manages the connections, whatever repositories they see', async () => {
        const { useCase, scans } = setup();
        scans.findById.mockResolvedValue(cloudScan as never);
        for (const scope of [undefined, ['123']])
            await expect(useCase.get('org', id, scope)).rejects.toThrow(
                'Security scan not found',
            );
        const seen = await useCase.get('org', id, ['123'], [], {
            cloudAccounts: true,
        });
        expect(seen.applicationReport?.accounts).toHaveLength(1);
    });
    it('are asked of the store only for who manages the connections', async () => {
        const { useCase, scans } = setup();
        await useCase.list('org', undefined);
        expect(scans.findRecent).toHaveBeenLastCalledWith('org', undefined, 20);
        await useCase.list('org', undefined, 20, [], { cloudAccounts: true });
        expect(scans.findRecent).toHaveBeenLastCalledWith(
            'org',
            undefined,
            20,
            undefined,
            true,
        );
    });
});
