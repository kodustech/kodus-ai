import { GetSecurityScansUseCase } from './get-security-scans.use-case';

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
            findings: [
                {
                    publisher: { repository },
                    subscriber: { repository: linked },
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
            findings: [],
        });
        expect(JSON.stringify(result)).not.toContain('"other"');
    }
    await expect(
        useCase.get('org', id, undefined, null),
    ).resolves.toMatchObject(record);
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
                findings: [
                    {
                        publisher: { repository: linked },
                        subscriber: { repository },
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
                expect(record.contractReport?.findings).toHaveLength(count);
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
