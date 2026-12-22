import {
    GetTimelineMarkersUseCase,
    IMPLEMENTATION_CHECK_V1_TITLE,
    IMPLEMENTATION_CHECK_V2_TITLE,
} from './get-timeline-markers.use-case';

const range = {
    organizationId: 'org-1',
    startDate: '2026-11-01',
    endDate: '2026-11-30',
};

const logEntry = (overrides: Record<string, unknown> = {}) => ({
    toJson: () => ({
        uuid: 'l1',
        organizationId: 'org-1',
        teamId: 't1',
        action: 'edit',
        userInfo: { userId: 'u1', userEmail: 'jane@acme.io' },
        changedData: [
            {
                actionDescription: 'Configuration Updated',
                previousValue: {},
                currentValue: {},
                description:
                    'User jane@acme.io changed code review configuration\n- Review Mode: from light to heavy',
            },
        ],
        createdAt: new Date('2026-11-10T12:00:00.000Z'),
        ...overrides,
    }),
});

describe('GetTimelineMarkersUseCase', () => {
    let reviewAnalytics: {
        getImplementationCheckMethodDates: jest.Mock;
        getRepositoryNames: jest.Mock;
    };
    let settingsLog: { findByOrganizationInRange: jest.Mock };
    let connectionAccess: { restrictionFor: jest.Mock };
    let useCase: GetTimelineMarkersUseCase;

    beforeEach(() => {
        reviewAnalytics = {
            getImplementationCheckMethodDates: jest
                .fn()
                .mockResolvedValue({ v1: null, v2: null }),
            getRepositoryNames: jest.fn().mockResolvedValue(new Map()),
        };
        settingsLog = {
            findByOrganizationInRange: jest.fn().mockResolvedValue([]),
        };
        connectionAccess = {
            restrictionFor: jest.fn().mockResolvedValue(null),
        };
        useCase = new GetTimelineMarkersUseCase(
            reviewAnalytics as any,
            settingsLog as any,
            connectionAccess as any,
        );
    });

    it('marks each check method that started inside the window', async () => {
        reviewAnalytics.getImplementationCheckMethodDates.mockResolvedValue({
            v1: '2026-11-17T09:00:00Z',
            v2: '2026-11-28T15:30:00Z',
        });

        const markers = await useCase.execute(range);

        expect(markers).toEqual([
            {
                date: '2026-11-17T09:00:00.000Z',
                kind: 'method',
                title: IMPLEMENTATION_CHECK_V1_TITLE,
                details: [],
            },
            {
                date: '2026-11-28T15:30:00.000Z',
                kind: 'method',
                title: IMPLEMENTATION_CHECK_V2_TITLE,
                details: [],
            },
        ]);
    });

    it('leaves out a method that started before or after the window', async () => {
        reviewAnalytics.getImplementationCheckMethodDates.mockResolvedValue({
            v1: '2026-10-17T09:00:00Z',
            v2: '2026-12-02T00:00:00Z',
        });

        await expect(useCase.execute(range)).resolves.toEqual([]);
    });

    it('counts the whole last day of a date-only window', async () => {
        reviewAnalytics.getImplementationCheckMethodDates.mockResolvedValue({
            v1: null,
            v2: '2026-11-30T22:00:00Z',
        });

        const markers = await useCase.execute(range);

        expect(markers.map((m) => m.title)).toEqual([
            IMPLEMENTATION_CHECK_V2_TITLE,
        ]);
        const [, from, to] =
            settingsLog.findByOrganizationInRange.mock.calls[0];
        expect(from.toISOString()).toBe('2026-11-01T00:00:00.000Z');
        expect(to.toISOString()).toBe('2026-11-30T23:59:59.999Z');
    });

    it('turns each settings log entry into a config marker, without who made it', async () => {
        settingsLog.findByOrganizationInRange.mockResolvedValue([
            logEntry({
                repository: { id: 'r1', name: 'acme/api' },
                changedData: [
                    {
                        actionDescription: 'Custom Agent Disabled',
                        description:
                            'User jane@acme.io disabled custom agent "Architecture"',
                    },
                ],
                createdAt: new Date('2026-11-12T08:00:00.000Z'),
            }),
            logEntry(),
        ]);

        const markers = await useCase.execute(range);

        expect(settingsLog.findByOrganizationInRange).toHaveBeenCalledWith(
            'org-1',
            expect.any(Date),
            expect.any(Date),
        );
        expect(markers).toEqual([
            {
                date: '2026-11-10T12:00:00.000Z',
                kind: 'config',
                title: 'Configuration Updated',
                details: [
                    'Changed code review configuration',
                    'Review Mode: from light to heavy',
                ],
            },
            {
                date: '2026-11-12T08:00:00.000Z',
                kind: 'config',
                title: 'Custom Agent Disabled (acme/api)',
                details: ['Disabled custom agent "Architecture"'],
            },
        ]);
        expect(JSON.stringify(markers)).not.toMatch(/jane|acme\.io|u1/);
    });

    it('leaves out entries about people and access', async () => {
        settingsLog.findByOrganizationInRange.mockResolvedValue([
            logEntry({
                changedData: [
                    {
                        actionDescription: 'User Role Changed',
                        description:
                            'User jane@acme.io changed role of "bob@acme.io" from Contributor to Owner',
                    },
                ],
            }),
            logEntry({
                changedData: [
                    {
                        actionDescription: 'User Invited',
                        description:
                            'User jane@acme.io invited "bob@acme.io" to the workspace',
                    },
                ],
            }),
        ]);

        await expect(useCase.execute(range)).resolves.toEqual([]);
    });

    it('redacts an email left inside a description', async () => {
        settingsLog.findByOrganizationInRange.mockResolvedValue([
            logEntry({
                changedData: [
                    {
                        actionDescription: 'Configuration Updated',
                        description:
                            'User jane@acme.io changed Kody Rules Learning — Excluded Reviewers from none to bob@acme.io',
                    },
                ],
            }),
        ]);

        const [marker] = await useCase.execute(range);

        expect(marker.details).toEqual([
            'Changed Kody Rules Learning — Excluded Reviewers from none to [redacted]',
        ]);
    });

    it('narrowed to a repository, keeps its changes and the ones above it', async () => {
        reviewAnalytics.getRepositoryNames.mockResolvedValue(
            new Map([
                ['r1', 'acme/api'],
                ['r2', 'acme/web'],
            ]),
        );
        settingsLog.findByOrganizationInRange.mockResolvedValue([
            logEntry({ repository: { id: 'r1', name: 'api' } }),
            logEntry({ repository: { id: 'r2', name: 'web' } }),
            logEntry(),
        ]);

        const markers = await useCase.execute({
            ...range,
            repository: 'acme/api',
        });

        expect(markers.map((m) => m.title)).toEqual([
            'Configuration Updated (api)',
            'Configuration Updated',
        ]);
    });

    it("gives a member scoped to some connections only their repository's own changes", async () => {
        reviewAnalytics.getRepositoryNames.mockResolvedValue(
            new Map([['r1', 'acme/api']]),
        );
        settingsLog.findByOrganizationInRange.mockResolvedValue([
            logEntry({ repository: { id: 'r1', name: 'api' } }),
            // Organization level: could name repositories of other connections.
            logEntry(),
        ]);
        const viewer = { uuid: 'u2', role: 'repo_admin' };
        connectionAccess.restrictionFor.mockResolvedValue({
            allowsRepository: () => true,
        });

        const markers = await useCase.execute(
            { ...range, repository: 'acme/api' },
            viewer,
        );

        expect(connectionAccess.restrictionFor).toHaveBeenCalledWith(viewer);
        expect(markers.map((m) => m.title)).toEqual([
            'Configuration Updated (api)',
        ]);
    });
});
