import { CockpitReviewAnalyticsService } from './cockpit-review-analytics.service';

const range = {
    organizationId: 'org-1',
    startDate: '2026-10-01',
    endDate: '2026-10-31',
};

// A suggestion the last implementation check could not decide, and that no
// earlier check recorded as applied.
// NULL-safe: suggestions no check has looked at since the column existed carry
// NULL, and must stay in the rate (a bare `= 'unmeasured'` under NOT drops them).
const UNDECIDED =
    /COALESCE\(s\."suggestionImplementationCheckOutcome", ''\) = 'unmeasured'/;

describe('CockpitReviewAnalyticsService — suggestions the check could not decide', () => {
    let ds: { query: jest.Mock };
    let service: CockpitReviewAnalyticsService;

    beforeEach(() => {
        ds = { query: jest.fn().mockResolvedValue([]) };
        service = new CockpitReviewAnalyticsService(ds as any);
    });

    it('keeps them out of the rates of every closed-PR aggregation', async () => {
        await service.getImplementationRateByCategory(range);

        const [sql] = ds.query.mock.calls[0];
        expect(sql).toMatch(UNDECIDED);
        expect(sql).toMatch(
            /AND NOT \(COALESCE\(s\."suggestionImplementationCheckOutcome"/,
        );
    });

    it('keeps them in what is not a rate: feedback votes count every delivered suggestion', async () => {
        await service.getNegativeFeedbackByCategory(range);

        const [sql] = ds.query.mock.calls[0];
        expect(sql).not.toMatch(/AND NOT \(COALESCE/);
    });

    it('counts every trigger of a Kody Rule, but rates it only on what was decided', async () => {
        ds.query.mockResolvedValue([
            {
                rule_id: 'r1',
                triggers: 10,
                rated: 4,
                implemented: 2,
                thumbs_up: 0,
                thumbs_down: 7,
                last_triggered_at: null,
            },
        ]);

        const [row] = await service.getKodyRulesUsage(range);

        const [sql] = ds.query.mock.calls[0];
        expect(sql).not.toMatch(/AND NOT \(COALESCE/);
        expect(sql).toMatch(/AS rated/);
        expect(row).toEqual(
            expect.objectContaining({
                triggers: 10,
                implemented: 2,
                rate: 0.5,
                thumbsDown: 7,
            }),
        );
    });

    it('returns no rate for a week or severity where nothing was decided, instead of 0%', async () => {
        ds.query.mockResolvedValue([
            {
                week_start: '2026-10-05',
                severity: 'critical',
                sent: 0,
                implemented: 0,
                not_measured: 3,
            },
        ]);

        const [week] = await service.getImplementationRateWeekly(range);

        expect(week.rate).toBeNull();
        expect(week.notMeasured).toBe(3);
        expect(week.bySeverity.critical).toBeUndefined();
    });

    it('counts them per week next to the rate instead of inside it', async () => {
        ds.query.mockResolvedValue([
            {
                week_start: '2026-10-05',
                severity: 'high',
                sent: 3,
                implemented: 1,
                not_measured: 2,
            },
            {
                week_start: '2026-10-05',
                severity: 'low',
                sent: 1,
                implemented: 1,
                not_measured: 0,
            },
        ]);

        const rows = await service.getImplementationRateWeekly(range);

        const [sql] = ds.query.mock.calls[0];
        expect(sql).toMatch(/AS not_measured/);
        expect(rows).toEqual([
            {
                weekStart: '2026-10-05',
                sent: 4,
                implemented: 2,
                notMeasured: 2,
                rate: 0.5,
                bySeverity: {
                    high: {
                        sent: 3,
                        implemented: 1,
                        notMeasured: 2,
                        rate: 0.33,
                    },
                    low: { sent: 1, implemented: 1, notMeasured: 0, rate: 1 },
                },
                notImplementedThumbsDown: 0,
            },
        ]);
    });

    it('lists them under the not_measured filter, and keeps them out of not_implemented', async () => {
        ds.query.mockResolvedValue([{ total: 0 }]);

        await service.searchSuggestions({
            ...range,
            implementationStatus: 'not_measured',
        });
        const [measuredSql] = ds.query.mock.calls[0];
        expect(measuredSql).toMatch(
            /AND \(COALESCE\(s\."suggestionImplementationCheckOutcome", ''\) = 'unmeasured'/,
        );

        ds.query.mockClear();
        await service.searchSuggestions({
            ...range,
            implementationStatus: 'not_implemented',
        });
        const [notImplementedSql] = ds.query.mock.calls[0];
        expect(notImplementedSql).toMatch(
            /AND NOT \(COALESCE\(s\."suggestionImplementationCheckOutcome"/,
        );
    });

    it('tells each listed suggestion whether its last check could not decide', async () => {
        ds.query
            .mockResolvedValueOnce([
                {
                    suggestion_id: 's-1',
                    implementation_status: 'not_implemented',
                    not_measured: true,
                    pull_request_id: 'pr-1',
                    pr_number: 7,
                    comment_id: null,
                },
            ])
            .mockResolvedValueOnce([{ total: 1 }]);

        const page = await service.searchSuggestions(range);

        expect(page.items[0]).toEqual(
            expect.objectContaining({
                suggestionId: 's-1',
                implementationStatus: 'not_implemented',
                notMeasured: true,
            }),
        );
    });
});

describe('CockpitReviewAnalyticsService — implementation rate by custom agent', () => {
    let ds: { query: jest.Mock };
    let service: CockpitReviewAnalyticsService;

    beforeEach(() => {
        ds = { query: jest.fn().mockResolvedValue([]) };
        service = new CockpitReviewAnalyticsService(ds as any);
    });

    it('groups the closed-PR scope by agent, with the same denominator and votes', async () => {
        ds.query.mockResolvedValue([
            {
                agent_id: 'agent-1',
                agent_name: 'Architecture',
                sent: 8,
                implemented: 2,
                not_measured: 3,
                thumbs_up: 1,
                thumbs_down: 4,
            },
        ]);

        const rows = await service.getImplementationRateByCustomAgent({
            ...range,
            repository: 'acme/api',
        });

        const [sql, params] = ds.query.mock.calls[0];
        // Same scope as the other rates: sent suggestions on PRs closed in the window.
        expect(sql).toMatch(/pr\."status" = 'closed'/);
        expect(sql).toMatch(
            /pr\."parsed_closed_at" BETWEEN \$2::timestamptz AND \$3::timestamptz/,
        );
        expect(sql).toMatch(/s\."suggestionDeliveryStatus" = 'sent'/);
        expect(sql).toMatch(/AND pr\.repo_full_name = \$4/);
        // Undecided suggestions are counted apart, not in the denominator.
        expect(sql).toContain(
            'COUNT(*) FILTER (WHERE NOT s.undecided)::int AS sent',
        );
        expect(sql).toContain(
            'JOIN "analytics"."pull_requests_opt" pr ON pr."_id" = s."pullRequestId"',
        );
        expect(sql).toContain('pr."organizationId" = $1');
        expect(sql).toContain('s."organizationId" = $1');
        expect(sql).toContain('pr."closedAt" IS NOT NULL');
        expect(sql).toContain('LEFT JOIN "analytics"."suggestion_feedback" f');
        expect(sql).toContain('s."suggestionImplementationCheckOutcome"');
        expect(sql).toContain('s."raw"->>\'singleCommentId\'');
        expect(sql).toContain(
            'f."suggestion_id" = s.target_id AND s.target_row = 1',
        );
        expect(sql).toMatch(/AS not_measured/);
        expect(sql).toMatch(
            /IN \('implemented','partially_implemented'\)\)::int AS implemented/,
        );
        expect(sql).toMatch(/LEFT JOIN "analytics"\."suggestion_feedback" f/);
        expect(sql).toMatch(/s\."customAgentId" IS NOT NULL/);
        expect(sql).toMatch(/GROUP BY s\."customAgentId"/);
        // The most recent name wins when an agent was renamed.
        expect(sql).toMatch(
            /array_agg\(s\."customAgentName" ORDER BY s\."suggestionCreatedAt" DESC/,
        );
        expect(params).toEqual([
            'org-1',
            '2026-10-01',
            '2026-10-31',
            'acme/api',
        ]);

        expect(rows).toEqual([
            {
                agentId: 'agent-1',
                agentName: 'Architecture',
                sent: 8,
                implemented: 2,
                notMeasured: 3,
                thumbsUp: 1,
                thumbsDown: 4,
                implementationRate: 0.25,
            },
        ]);
    });

    it('gives a rate of 0 to an agent with nothing decided', async () => {
        ds.query.mockResolvedValue([
            {
                agent_id: 'agent-2',
                agent_name: null,
                sent: 0,
                implemented: 0,
                not_measured: 5,
                thumbs_up: 0,
                thumbs_down: 0,
            },
        ]);

        const [row] = await service.getImplementationRateByCustomAgent(range);

        expect(row.implementationRate).toBe(0);
        expect(row.notMeasured).toBe(5);
    });
});

describe('CockpitReviewAnalyticsService — rejected suggestions per week', () => {
    it('counts decided, not applied suggestions with a 👎, per week', async () => {
        const ds = {
            query: jest.fn().mockResolvedValue([
                {
                    week_start: '2026-10-05',
                    severity: 'high',
                    sent: 3,
                    implemented: 1,
                    not_measured: 0,
                    not_implemented_thumbs_down: 2,
                },
                {
                    week_start: '2026-10-05',
                    severity: 'low',
                    sent: 2,
                    implemented: 0,
                    not_measured: 0,
                    not_implemented_thumbs_down: 1,
                },
            ]),
        };
        const service = new CockpitReviewAnalyticsService(ds as any);

        const [week] = await service.getImplementationRateWeekly(range);

        const [sql] = ds.query.mock.calls[0];
        expect(sql).toMatch(/LEFT JOIN "analytics"\."suggestion_feedback" f/);
        expect(sql).toMatch(
            /WHERE NOT \(COALESCE[\s\S]*NOT IN \('implemented','partially_implemented'\)\)[\s\S]*COALESCE\(f\."thumbs_down", 0\) > 0[\s\S]*AS not_implemented_thumbs_down/,
        );
        expect(week.notImplementedThumbsDown).toBe(3);
        // Existing fields are unchanged.
        expect(week.sent).toBe(5);
        expect(week.implemented).toBe(1);
    });
});

describe('CockpitReviewAnalyticsService — method dates and explorer by agent', () => {
    let ds: { query: jest.Mock };
    let service: CockpitReviewAnalyticsService;

    beforeEach(() => {
        ds = { query: jest.fn().mockResolvedValue([]) };
        service = new CockpitReviewAnalyticsService(ds as any);
    });

    it('finds when each check method first measured a suggestion of the org', async () => {
        ds.query.mockResolvedValue([{ v1: '2026-11-17T10:00:00Z', v2: null }]);

        const dates = await service.getImplementationCheckMethodDates('org-1');

        const [sql, params] = ds.query.mock.calls[0];
        expect(sql).toMatch(
            /"suggestionImplementationCheckOutcome" IS NOT NULL/,
        );
        expect(sql).toMatch(/"suggestionImplementationCheckVersion" >= 2/);
        expect(params).toEqual(['org-1']);
        expect(dates).toEqual({ v1: '2026-11-17T10:00:00Z', v2: null });
    });

    it('filters the explorer by custom agent and returns the agent on each row', async () => {
        ds.query
            .mockResolvedValueOnce([
                {
                    suggestion_id: 's-1',
                    pull_request_id: 'pr-1',
                    pr_number: 7,
                    comment_id: null,
                    custom_agent_id: 'agent-1',
                    custom_agent_name: 'Architecture',
                },
            ])
            .mockResolvedValueOnce([{ total: 1 }]);

        const page = await service.searchSuggestions({
            ...range,
            customAgentId: 'agent-1',
        });

        const [sql, params] = ds.query.mock.calls[0];
        expect(sql).toMatch(/AND s\."customAgentId" = \$4/);
        expect(sql).toMatch(/s\."customAgentName" AS custom_agent_name/);
        expect(params[3]).toBe('agent-1');
        expect(page.items[0]).toEqual(
            expect.objectContaining({
                customAgentId: 'agent-1',
                customAgentName: 'Architecture',
            }),
        );
    });
});
