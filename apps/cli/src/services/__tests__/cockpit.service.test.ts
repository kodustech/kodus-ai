import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../api/cockpit.api.js', () => ({
    cockpitApi: {
        get: vi.fn(),
        listSelectedRepositories: vi.fn(),
        getMetricsVisibility: vi.fn(),
    },
}));

vi.mock('../user-context.service.js', () => ({
    userContextService: {
        resolve: vi.fn(),
    },
}));

import { ApiError } from '../../types/errors.js';
import { cockpitApi } from '../api/cockpit.api.js';
import { cockpitService, resolveDateRange } from '../cockpit.service.js';
import { userContextService } from '../user-context.service.js';

const mockApi = vi.mocked(cockpitApi);
const mockContext = vi.mocked(userContextService);

const context = {
    accessToken: 'eyJ.user.token',
    organizationId: 'org-1',
    teamId: 'team-1',
    teamName: 'Platform',
};

const repositories = [
    {
        id: 'repo-1',
        name: 'api',
        full_name: 'acme/api',
        organizationName: 'acme',
    },
    {
        id: 'repo-2',
        name: 'web',
        full_name: 'acme/web',
        organizationName: 'acme',
    },
];

describe('resolveDateRange', () => {
    it('defaults to the last 15 days, like the Cockpit', () => {
        expect(resolveDateRange({}, new Date(2026, 10, 2, 15, 0))).toEqual({
            startDate: '2026-10-18',
            endDate: '2026-11-02',
        });
    });

    it('counts the default window back from --to', () => {
        expect(resolveDateRange({ to: '2026-03-31' })).toEqual({
            startDate: '2026-03-16',
            endDate: '2026-03-31',
        });
    });

    it('rejects a non ISO date and an inverted range', () => {
        expect(() => resolveDateRange({ from: '10/01/2026' })).toThrow(
            /Use YYYY-MM-DD/,
        );
        expect(() =>
            resolveDateRange({ from: '2026-10-10', to: '2026-10-01' }),
        ).toThrow(/after --to/);
    });
});

describe('cockpitService.getTab', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockContext.resolve.mockResolvedValue(context);
        mockApi.listSelectedRepositories.mockResolvedValue(repositories);
        mockApi.getMetricsVisibility.mockResolvedValue(null);
        mockApi.get.mockImplementation(async (_token, path) => ({ path }));
    });

    it('productivity calls every endpoint the tab renders with the page params', async () => {
        const result = await cockpitService.getTab('productivity', {
            from: '2026-10-01',
            to: '2026-10-15',
            repo: 'acme/web',
            team: 'Platform',
        });

        expect(mockContext.resolve).toHaveBeenCalledWith('Cockpit', {
            team: 'Platform',
        });
        const paths = mockApi.get.mock.calls.map((call) => call[1]);
        expect(paths).toEqual([
            '/productivity/highlights/deploy-frequency',
            '/productivity/highlights/lead-time-for-change',
            '/code-health/highlights/bug-ratio',
            '/productivity/highlights/pr-size',
            '/productivity/charts/lead-time-breakdown',
            '/productivity/charts/lead-time-for-change',
            '/productivity/charts/pull-requests-opened-vs-closed',
            '/productivity/charts/pull-requests-by-developer',
            '/productivity/charts/developer-activity',
        ]);
        for (const call of mockApi.get.mock.calls) {
            expect(call[0]).toBe('eyJ.user.token');
            expect(call[2]).toEqual({
                organizationId: 'org-1',
                startDate: '2026-10-01',
                endDate: '2026-10-15',
                repository: 'acme/web',
            });
        }
        expect(result.repository).toEqual({
            id: 'repo-2',
            fullName: 'acme/web',
        });
        expect(result.metrics.deployFrequency).toEqual({
            path: '/productivity/highlights/deploy-frequency',
        });
        expect(result.errors).toEqual({});
    });

    it('kodus-review keeps the other cards when one endpoint fails', async () => {
        mockApi.get.mockImplementation(async (_token, path) => {
            if (path.endsWith('kody-rules-health')) {
                throw new ApiError(500, 'boom');
            }
            return [];
        });

        const result = await cockpitService.getTab('kodus-review', {});

        expect(mockApi.get).toHaveBeenCalledTimes(13);
        const paths = mockApi.get.mock.calls.map((call) => call[1]);
        expect(paths).toContain(
            '/review-analytics/charts/implementation-rate-by-custom-agent',
        );
        expect(paths).toContain('/review-analytics/charts/timeline-markers');
        expect(result.metrics.kodyRulesHealth).toBeNull();
        expect(result.errors).toEqual({ kodyRulesHealth: 'boom' });
        expect(result.metrics.implementationRateWeekly).toEqual([]);
        expect(mockApi.get.mock.calls[0][2]).not.toHaveProperty(
            'repository',
            expect.anything(),
        );
    });

    it('surfaces a 403 (role or plan without Cockpit) as one clear error', async () => {
        mockApi.get.mockRejectedValue(
            new ApiError(
                403,
                'cockpit: organization is not on a supported tier',
            ),
        );

        await expect(
            cockpitService.getTab('productivity', {}),
        ).rejects.toMatchObject({
            code: 'API_REQUEST_FAILED',
            message: expect.stringContaining('not on a supported tier'),
        });
    });

    it('intent reads the business logic endpoint with team and repository', async () => {
        await cockpitService.getTab('intent', {
            from: '2026-10-01',
            to: '2026-10-15',
            repo: 'repo-1',
        });

        expect(mockApi.get).toHaveBeenCalledWith(
            'eyJ.user.token',
            '/business-logic/intent',
            {
                startDate: '2026-10-01',
                endDate: '2026-10-15',
                teamId: 'team-1',
                repository: 'acme/api',
            },
        );
    });

    it("code-areas maps the team's first repository when none is given", async () => {
        const result = await cockpitService.getTab('code-areas', {});

        expect(mockApi.get).toHaveBeenCalledWith(
            'eyJ.user.token',
            '/code-management/area-risk-map',
            { repositoryId: 'repo-1', teamId: 'team-1' },
        );
        expect(result.repository).toEqual({
            id: 'repo-1',
            fullName: 'acme/api',
        });
    });

    it('rejects a repository the team has not selected', async () => {
        await expect(
            cockpitService.getTab('productivity', { repo: 'acme/other' }),
        ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
        expect(mockApi.get).not.toHaveBeenCalled();
    });

    it('rejects an unknown tab before any request', async () => {
        await expect(
            cockpitService.getTab('code-health' as never, {}),
        ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
        expect(mockContext.resolve).not.toHaveBeenCalled();
    });
});

describe('cockpit visibility settings', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockContext.resolve.mockResolvedValue(context);
        mockApi.listSelectedRepositories.mockResolvedValue(repositories);
        mockApi.get.mockResolvedValue({ value: 1 });
    });

    it('skips the cards the organization turned off, as the web does', async () => {
        mockApi.getMetricsVisibility.mockResolvedValue({
            summary: { deployFrequency: false },
            details: { teamActivity: false, prCycleTime: false },
        });

        const result = await cockpitService.getTab('productivity', {});

        expect(result.hidden).toEqual([
            'deployFrequency',
            'prCycleTimeWeekly',
            'teamActivity',
        ]);
        expect(result.metrics).not.toHaveProperty('deployFrequency');
        expect(result.metrics).toHaveProperty('prCycleTime');
        const paths = mockApi.get.mock.calls.map((call) => call[1]);
        expect(paths).not.toContain(
            '/productivity/highlights/deploy-frequency',
        );
        expect(paths).not.toContain('/productivity/charts/developer-activity');
    });

    it('refuses a tab the organization turned off', async () => {
        mockApi.getMetricsVisibility.mockResolvedValue({
            tabs: { intent: false },
        });

        await expect(cockpitService.getTab('intent', {})).rejects.toEqual(
            expect.objectContaining({ code: 'INVALID_INPUT' }),
        );
        expect(mockApi.get).not.toHaveBeenCalled();
    });

    it('keeps productivity when both summary tabs are off', async () => {
        mockApi.getMetricsVisibility.mockResolvedValue({
            tabs: { kodusReview: false, productivity: false },
        });

        await expect(
            cockpitService.getTab('productivity', {}),
        ).resolves.toEqual(expect.objectContaining({ tab: 'productivity' }));
    });

    it('shows everything when the settings cannot be read', async () => {
        mockApi.getMetricsVisibility.mockRejectedValue(new Error('boom'));

        const result = await cockpitService.getTab('productivity', {});

        expect(result.hidden).toEqual([]);
    });
});

describe('cockpitService.getSuggestions', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockContext.resolve.mockResolvedValue(context);
        mockApi.listSelectedRepositories.mockResolvedValue(repositories);
        mockApi.getMetricsVisibility.mockResolvedValue(null);
    });

    it('calls /review-analytics/suggestions with all filters, inclusive UTC bounds, and pagination', async () => {
        const expectedItem = {
            suggestionId: 's-1',
            repository: 'acme/web',
            repositoryId: 'repo-2',
            filePath: 'src/auth.ts',
            category: 'security',
            severity: 'critical',
            implementationStatus: 'not_implemented',
            notMeasured: false,
            summary: 'Verify webhook signature',
            existingCode: null,
            improvedCode: null,
            language: 'ts',
            pullRequestId: 'pr-1',
            prNumber: 99,
            commentId: 123,
            createdAt: '2026-10-10T10:00:00Z',
            customAgentId: 'agent-1',
            customAgentName: 'Security reviewer',
            singleCommentId: null,
        };
        mockApi.get.mockResolvedValue({
            total: 42,
            page: 2,
            pageSize: 10,
            items: [expectedItem],
        });

        const result = await cockpitService.getSuggestions({
            from: '2026-10-01',
            to: '2026-10-15',
            repo: 'acme/web',
            team: 'Platform',
            category: 'security',
            severity: 'CRITICAL',
            status: 'not_implemented',
            rule: 'rule-uuid-1',
            agent: 'agent-1',
            search: 'webhook',
            page: '2',
            pageSize: '10',
        });

        expect(mockApi.get).toHaveBeenCalledWith(
            'eyJ.user.token',
            '/review-analytics/suggestions',
            {
                organizationId: 'org-1',
                startDate: new Date('2026-10-01T00:00:00').toISOString(),
                endDate: new Date('2026-10-15T23:59:59.999').toISOString(),
                repository: 'acme/web',
                category: 'security',
                severity: 'critical',
                ruleId: 'rule-uuid-1',
                customAgentId: 'agent-1',
                implementationStatus: 'not_implemented',
                search: 'webhook',
                page: 2,
                pageSize: 10,
            },
        );
        expect(result).toEqual({
            team: { id: 'team-1', name: 'Platform' },
            range: { startDate: '2026-10-01', endDate: '2026-10-15' },
            repository: {
                id: 'repo-2',
                fullName: 'acme/web',
            },
            filters: {
                category: 'security',
                severity: 'critical',
                status: 'not_implemented',
                ruleId: 'rule-uuid-1',
                customAgentId: 'agent-1',
                search: 'webhook',
            },
            total: 42,
            page: 2,
            pageSize: 10,
            items: [expectedItem],
        });
    });

    it('uses defaults when optional numeric inputs are blank or whitespace-only', async () => {
        mockApi.get.mockResolvedValue({
            total: 0,
            page: 1,
            pageSize: 20,
            items: [],
        });

        const result = await cockpitService.getSuggestions({
            from: '2026-10-01',
            to: '2026-10-15',
            page: '   ',
            pageSize: '\t ',
        });

        expect(mockApi.get).toHaveBeenCalledWith(
            'eyJ.user.token',
            '/review-analytics/suggestions',
            {
                organizationId: 'org-1',
                startDate: new Date('2026-10-01T00:00:00').toISOString(),
                endDate: new Date('2026-10-15T23:59:59.999').toISOString(),
                repository: undefined,
                category: undefined,
                severity: undefined,
                ruleId: undefined,
                customAgentId: undefined,
                implementationStatus: undefined,
                search: undefined,
                page: 1,
                pageSize: 20,
            },
        );
        expect(result.page).toBe(1);
        expect(result.pageSize).toBe(20);
    });

    it('rejects invalid status, page, and page-size before any API call', async () => {
        await expect(
            cockpitService.getSuggestions({ status: 'bogus' }),
        ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

        await expect(
            cockpitService.getSuggestions({ page: '0' }),
        ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

        await expect(
            cockpitService.getSuggestions({ pageSize: '101' }),
        ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

        expect(mockContext.resolve).not.toHaveBeenCalled();
        expect(mockApi.get).not.toHaveBeenCalled();
    });

    it('propagates visibility lookup failures instead of assuming the tab is enabled', async () => {
        mockApi.getMetricsVisibility.mockRejectedValue(
            new ApiError(500, 'visibility service down'),
        );

        await expect(cockpitService.getSuggestions({})).rejects.toMatchObject({
            statusCode: 500,
            message: 'visibility service down',
        });
        expect(mockApi.get).not.toHaveBeenCalled();
    });

    it('treats a 404 visibility response as unset settings', async () => {
        mockApi.getMetricsVisibility.mockRejectedValue(
            new ApiError(404, 'not found'),
        );
        mockApi.get.mockResolvedValue({
            total: 0,
            page: 1,
            pageSize: 20,
            items: [],
        });

        const result = await cockpitService.getSuggestions({
            from: '2026-10-01',
            to: '2026-10-15',
        });
        expect(result.total).toBe(0);
    });

    it('rejects malformed suggestion payloads instead of reporting zero results', async () => {
        mockApi.get.mockResolvedValue({ unexpected: true });

        await expect(cockpitService.getSuggestions({})).rejects.toMatchObject({
            code: 'API_REQUEST_FAILED',
            message: 'Unexpected response from /review-analytics/suggestions.',
        });
    });

    it('tells connection-scoped members to pass --repo on a structured scope 403', async () => {
        mockApi.get.mockRejectedValue(
            new ApiError(
                403,
                'Your access covers some of the Git connections of the workspace: choose one of their repositories.',
                'COCKPIT_REPOSITORY_REQUIRED',
            ),
        );

        await expect(cockpitService.getSuggestions({})).rejects.toMatchObject({
            code: 'API_REQUEST_FAILED',
            message:
                'Your access covers only some Git connections: pass --repo <owner/name>.',
        });
    });

    it('keeps the generic 403 message when no recognized error code is present', async () => {
        mockApi.get.mockRejectedValue(
            new ApiError(
                403,
                'choose one of their repositories (unstructured text)',
            ),
        );

        await expect(cockpitService.getSuggestions({})).rejects.toMatchObject({
            code: 'API_REQUEST_FAILED',
            message: 'Cockpit is not available for this user or plan.',
        });
    });

    it('surfaces 403 as a clear Cockpit access error', async () => {
        mockApi.get.mockRejectedValue(
            new ApiError(
                403,
                'cockpit: organization is not on a supported tier',
            ),
        );

        await expect(cockpitService.getSuggestions({})).rejects.toMatchObject({
            code: 'API_REQUEST_FAILED',
            message: 'Cockpit is not available for this user or plan.',
        });
    });
});
