import { stripVTControlCharacters } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../services/cockpit.service.js', async (importOriginal) => ({
    ...(await importOriginal<
        typeof import('../../../services/cockpit.service.js')
    >()),
    cockpitService: { getTab: vi.fn(), getSuggestions: vi.fn() },
}));

import { cockpitService } from '../../../services/cockpit.service.js';
import { cockpitSuggestionsAction, cockpitTabAction } from '../command.js';

const base = {
    team: { id: 'team-1', name: 'Core' },
    range: { startDate: '2026-10-01', endDate: '2026-10-31' },
    repository: null,
    hidden: [],
};

function output(spy: ReturnType<typeof vi.spyOn>): string {
    return spy.mock.calls.map((call) => call.join(' ')).join('\n');
}

function outputLines(spy: ReturnType<typeof vi.spyOn>): string[] {
    return spy.mock.calls.map((call) =>
        stripVTControlCharacters(call.join(' ')),
    );
}

function suggestionsLine(spy: ReturnType<typeof vi.spyOn>): string | undefined {
    return output(spy)
        .split('\n')
        .find((line) => line.startsWith('Suggestions:'));
}

describe('cockpit terminal output', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('says a failed metric is unavailable instead of printing zeros', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.mocked(cockpitService.getTab).mockResolvedValue({
            ...base,
            tab: 'kodus-review',
            metrics: { implementationRateWeekly: null },
            errors: { implementationRateWeekly: 'Bad gateway' },
        });

        await cockpitTabAction('kodus-review', {});

        expect(output(log)).toContain('Suggestions: unavailable');
        expect(output(log)).not.toContain('0 sent');
    });

    it('prints how many not-implemented suggestions got a 👎', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.mocked(cockpitService.getTab).mockResolvedValue({
            ...base,
            tab: 'kodus-review' as const,
            metrics: {
                implementationRateWeekly: [
                    { sent: 10, implemented: 6, notImplementedThumbsDown: 1 },
                    { sent: 9, implemented: 6, notImplementedThumbsDown: 1 },
                ],
            },
            errors: {},
        });

        await cockpitTabAction('kodus-review', {});

        expect(suggestionsLine(log)).toBe(
            'Suggestions: 19 sent, 12 implemented (63.2%), 7 not implemented, of which 2 with 👎',
        );
    });

    it('leaves the 👎 clause out when the API did not compute it', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.mocked(cockpitService.getTab).mockResolvedValue({
            ...base,
            tab: 'kodus-review' as const,
            metrics: {
                implementationRateWeekly: [{ sent: 10, implemented: 6 }],
            },
            errors: {},
        });

        await cockpitTabAction('kodus-review', {});

        expect(suggestionsLine(log)).toBe(
            'Suggestions: 10 sent, 6 implemented (60.0%), 4 not implemented',
        );
    });

    it('prints the custom agents and the change markers of kodus-review', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        const result = {
            ...base,
            tab: 'kodus-review' as const,
            metrics: {
                implementationRateWeekly: [],
                implementationRateByCustomAgent: [
                    {
                        agentId: 'a-1',
                        agentName: 'Security reviewer',
                        sent: 10,
                        implemented: 4,
                        notMeasured: 2,
                        thumbsUp: 3,
                        thumbsDown: 1,
                        implementationRate: 0.4,
                    },
                ],
                timelineMarkers: [
                    {
                        date: '2026-10-20T12:00:00.000Z',
                        kind: 'config',
                        title: 'Custom agent added',
                        details: ['Security reviewer'],
                    },
                    {
                        date: '2026-10-05T09:00:00.000Z',
                        kind: 'method',
                        title: 'Implementation check v2',
                        details: [],
                    },
                ],
            },
            errors: {},
        };
        vi.mocked(cockpitService.getTab).mockResolvedValue(result);

        await cockpitTabAction('kodus-review', {});

        const text = output(log);
        expect(text).toContain('Custom agents:');
        expect(text).toContain(
            'Security reviewer: 40.0% — 4/10 implemented, 2 not measured, 3 👍 1 👎',
        );
        expect(text).toContain('Changes in this period:');
        // Oldest first.
        expect(
            text.indexOf('2026-10-05 [method] Implementation check v2'),
        ).toBeLessThan(text.indexOf('2026-10-20 [config] Custom agent added'));
        expect(text).toContain('      Security reviewer');

        log.mockClear();
        await cockpitTabAction('kodus-review', { json: true });
        const json = JSON.parse(output(log));
        expect(json.metrics.implementationRateByCustomAgent).toEqual(
            result.metrics.implementationRateByCustomAgent,
        );
        expect(json.metrics.timelineMarkers).toEqual(
            result.metrics.timelineMarkers,
        );
    });

    it('collapses repeated same-day timeline markers in terminal output', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.mocked(cockpitService.getTab).mockResolvedValue({
            ...base,
            tab: 'kodus-review' as const,
            metrics: {
                implementationRateWeekly: [],
                timelineMarkers: [
                    ...Array.from({ length: 5 }, (_, i) => ({
                        date: `2026-10-08T10:0${i}:00.000Z`,
                        kind: 'config',
                        title: 'Kody Rule Created (kodus-ai)',
                        details: [`Created "Rule ${i}"`],
                    })),
                    {
                        date: '2026-10-15T09:00:00.000Z',
                        kind: 'method',
                        title: 'Implementation check v2',
                        details: [],
                    },
                ],
            },
            errors: {},
        });

        await cockpitTabAction('kodus-review', {});

        const lines = outputLines(log);
        const start = lines.indexOf('Changes in this period:');
        expect(lines.slice(start, start + 3)).toEqual([
            'Changes in this period:',
            '  2026-10-08 [config] Kody Rule Created (kodus-ai) (×5)',
            '  2026-10-15 [method] Implementation check v2',
        ]);
    });

    it('says when no custom agent sent a suggestion, or when the read failed', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.mocked(cockpitService.getTab).mockResolvedValueOnce({
            ...base,
            tab: 'kodus-review',
            metrics: {
                implementationRateByCustomAgent: [],
                timelineMarkers: [],
            },
            errors: {},
        });
        vi.mocked(cockpitService.getTab).mockResolvedValueOnce({
            ...base,
            tab: 'kodus-review',
            metrics: {
                implementationRateByCustomAgent: null,
                timelineMarkers: null,
            },
            errors: {
                implementationRateByCustomAgent: 'Bad gateway',
                timelineMarkers: 'Bad gateway',
            },
        });

        await cockpitTabAction('kodus-review', {});
        await cockpitTabAction('kodus-review', {});

        const text = output(log);
        expect(text).toContain('Custom agents: no suggestions in this period');
        expect(text).toContain('Custom agents: unavailable');
        expect(text).toContain('Changes: unavailable');
        expect(text).not.toContain('Changes in this period');
    });

    it('does not report a failed intent or area read as empty data', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.mocked(cockpitService.getTab).mockResolvedValueOnce({
            ...base,
            tab: 'intent',
            metrics: { intent: null },
            errors: { intent: 'Bad gateway' },
        });
        vi.mocked(cockpitService.getTab).mockResolvedValueOnce({
            ...base,
            tab: 'code-areas',
            metrics: { areaRiskMap: { rankedAreaPaths: 'oops' } },
            errors: {},
        });

        await cockpitTabAction('intent', {});
        await cockpitTabAction('code-areas', {});

        expect(output(log)).toContain('unavailable right now');
        expect(output(log)).not.toContain('No pull requests were checked');
        // A non-array payload does not crash or print character by character.
        expect(output(log)).toContain('No code areas mapped');
    });

    it('prints paginated suggestions in terminal and raw JSON with --json', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        const payload = {
            team: { id: 'team-1', name: 'Core' },
            range: { startDate: '2026-10-01', endDate: '2026-10-31' },
            repository: null,
            filters: { status: 'not_implemented' as const },
            total: 25,
            page: 1,
            pageSize: 20,
            items: [
                {
                    suggestionId: 's-1',
                    repository: 'acme/api',
                    repositoryId: 'repo-1',
                    filePath: 'src/billing.ts',
                    category: 'security',
                    severity: 'critical',
                    implementationStatus: 'not_implemented',
                    notMeasured: false,
                    summary: 'Check idempotency key before charging',
                    existingCode: null,
                    improvedCode: null,
                    language: 'ts',
                    pullRequestId: 'pr-1',
                    prNumber: 412,
                    commentId: 88,
                    createdAt: '2026-10-12T10:00:00Z',
                    customAgentId: 'a-1',
                    customAgentName: 'Security reviewer',
                    singleCommentId: null,
                },
            ],
        };
        vi.mocked(cockpitService.getSuggestions).mockResolvedValue(payload);

        await cockpitSuggestionsAction({ status: 'not_implemented' });

        expect(outputLines(log)).toEqual([
            'Cockpit · suggestions · Core · all repositories · 2026-10-01 → 2026-10-31',
            'Showing 1-1 of 25 suggestions (page 1/2):',
            '  [critical] not_implemented · acme/api#412 · src/billing.ts (security) · agent: Security reviewer',
            '      Check idempotency key before charging',
            'Next page: --page 2. Use --json for full code diffs, IDs and metadata.',
        ]);

        log.mockClear();
        await cockpitSuggestionsAction({
            status: 'not_implemented',
            json: true,
        });
        expect(JSON.parse(output(log))).toEqual(payload);
    });

    it('displays unverified when implementationStatus is absent', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.mocked(cockpitService.getSuggestions).mockResolvedValue({
            team: { id: 'team-1', name: 'Core' },
            range: { startDate: '2026-10-01', endDate: '2026-10-31' },
            repository: null,
            filters: {},
            total: 1,
            page: 1,
            pageSize: 20,
            items: [
                {
                    suggestionId: 's-2',
                    repository: 'acme/api',
                    repositoryId: 'repo-1',
                    filePath: 'src/index.ts',
                    category: 'bug',
                    severity: 'medium',
                    implementationStatus: null,
                    notMeasured: false,
                    summary: null,
                    existingCode: null,
                    improvedCode: null,
                    language: 'ts',
                    pullRequestId: 'pr-2',
                    prNumber: 12,
                    commentId: null,
                    createdAt: '2026-10-12T10:00:00Z',
                    customAgentId: null,
                    customAgentName: null,
                    singleCommentId: null,
                },
            ],
        });

        await cockpitSuggestionsAction({});

        expect(outputLines(log)).toEqual([
            'Cockpit · suggestions · Core · all repositories · 2026-10-01 → 2026-10-31',
            'Showing 1-1 of 1 suggestions (page 1/1):',
            '  [medium] unverified · acme/api#12 · src/index.ts (bug)',
            'Use --json for full code diffs, IDs and metadata.',
        ]);
    });

    it('reports out-of-range pages separately from zero matching suggestions', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.mocked(cockpitService.getSuggestions).mockResolvedValue({
            team: { id: 'team-1', name: 'Core' },
            range: { startDate: '2026-10-01', endDate: '2026-10-31' },
            repository: null,
            filters: {},
            total: 25,
            page: 9,
            pageSize: 20,
            items: [],
        });

        await cockpitSuggestionsAction({ page: '9' });

        expect(outputLines(log)).toEqual([
            'Cockpit · suggestions · Core · all repositories · 2026-10-01 → 2026-10-31',
            'Page 9 is out of range (25 matching suggestions across 2 pages).',
        ]);
    });

    it('prints an empty-state message when no suggestions match', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.mocked(cockpitService.getSuggestions).mockResolvedValue({
            team: { id: 'team-1', name: 'Core' },
            range: { startDate: '2026-10-01', endDate: '2026-10-31' },
            repository: null,
            filters: {},
            total: 0,
            page: 1,
            pageSize: 20,
            items: [],
        });

        await cockpitSuggestionsAction({});

        expect(outputLines(log)).toEqual([
            'Cockpit · suggestions · Core · all repositories · 2026-10-01 → 2026-10-31',
            'No suggestions match these filters.',
        ]);
    });
});
