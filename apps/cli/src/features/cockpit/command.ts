import chalk from 'chalk';
import { Command } from 'commander';
import {
    cockpitService,
    type CockpitOptions,
    type CockpitTab,
    type CockpitTabResult,
} from '../../services/cockpit.service.js';
import { exitWithCode } from '../../utils/cli-exit.js';
import { normalizeCommandError } from '../../utils/command-errors.js';
import { cliError, cliInfo } from '../../utils/logger.js';

export type CockpitCommandOptions = CockpitOptions & { json?: boolean };

type Period = { [key: string]: number | undefined };
type Highlight = {
    currentPeriod?: Period;
    previousPeriod?: Period;
    comparison?: { percentageChange?: number; trend?: string };
};

const TAB_DESCRIPTIONS: Record<CockpitTab, string> = {
    'kodus-review':
        'Kodus Review tab: implementation rate (weekly, by category, severity and custom agent), change markers, ignored criticals, 👍/👎 feedback, review outcomes, repository and Kody Rules health.',
    'intent':
        'Delivered as asked tab: pull requests checked against their task (business logic validation runs).',
    'productivity':
        'Productivity tab: deploy frequency, PR cycle time (lead time p75), bug ratio, PR size, lead time breakdown, PRs opened vs closed, PRs by developer, team activity.',
    'code-areas':
        'Code hotspots tab: the areas of one repository that change most and carry the most bug fixes.',
};

function formatNumber(value: unknown, digits = 1): string {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return '-';
    }
    return Number.isInteger(value) ? String(value) : value.toFixed(digits);
}

function formatChange(highlight: Highlight | null | undefined): string {
    const change = highlight?.comparison?.percentageChange;
    if (typeof change !== 'number' || !Number.isFinite(change)) {
        return '';
    }
    const sign = change > 0 ? '+' : '';
    return chalk.dim(` (${sign}${change.toFixed(1)}% vs previous period)`);
}

// Review analytics rates are fractions (0..1).
function formatPercent(rate: unknown): string {
    if (typeof rate !== 'number' || !Number.isFinite(rate)) {
        return '-';
    }
    return `${(rate * 100).toFixed(1)}%`;
}

// The bug-ratio highlight already comes as a percentage
// (libs/cockpit/infrastructure/services/cockpit-code-health.service.ts).
function formatPercentValue(value: unknown): string {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return '-';
    }
    return `${value.toFixed(1)}%`;
}

function countRows(value: unknown): string {
    return Array.isArray(value) ? `${value.length} rows` : '-';
}

function printProductivity(metrics: Record<string, unknown>): void {
    const deploy = metrics.deployFrequency as Highlight | null;
    const cycle = metrics.prCycleTime as Highlight | null;
    const bug = metrics.bugRatio as Highlight | null;
    const size = metrics.prSize as Highlight | null;

    if ('deployFrequency' in metrics) {
        cliInfo(
            `Deploy frequency: ${formatNumber(deploy?.currentPeriod?.totalDeployments)} deployments, ${formatNumber(deploy?.currentPeriod?.averagePerWeek)}/week${formatChange(deploy)}`,
        );
    }
    if ('prCycleTime' in metrics) {
        cliInfo(
            `PR cycle time (p75): ${formatNumber(cycle?.currentPeriod?.leadTimeP75Hours)} h${formatChange(cycle)}`,
        );
    }
    if ('bugRatio' in metrics) {
        cliInfo(
            `Bug ratio: ${formatPercentValue(bug?.currentPeriod?.ratio)} (${formatNumber(bug?.currentPeriod?.bugFixPRs)} of ${formatNumber(bug?.currentPeriod?.totalPRs)} PRs)${formatChange(bug)}`,
        );
    }
    if ('prSize' in metrics) {
        cliInfo(
            `PR size: ${formatNumber(size?.currentPeriod?.averagePRSize)} lines avg over ${formatNumber(size?.currentPeriod?.totalPRs)} PRs${formatChange(size)}`,
        );
    }
    cliInfo(
        chalk.dim(
            `Charts: lead time breakdown ${countRows(metrics.leadTimeBreakdown)}, cycle time weekly ${countRows(metrics.prCycleTimeWeekly)}, opened vs closed ${countRows(metrics.prsOpenedVsClosed)}, by developer ${countRows(metrics.prsMergedByDeveloper)}, team activity ${countRows(metrics.teamActivity)}. Use --json for the series.`,
        ),
    );
}

type CustomAgentRow = {
    agentName?: string;
    sent?: number;
    implemented?: number;
    notMeasured?: number;
    thumbsUp?: number;
    thumbsDown?: number;
    implementationRate?: number;
};

type TimelineMarkerRow = {
    date?: string;
    kind?: string;
    title?: string;
    details?: unknown;
};

function printCustomAgents(
    metrics: Record<string, unknown>,
    failed: Set<string>,
): void {
    if (!('implementationRateByCustomAgent' in metrics)) {
        return;
    }
    if (failed.has('implementationRateByCustomAgent')) {
        cliInfo('Custom agents: unavailable');
        return;
    }
    const rows = metrics.implementationRateByCustomAgent;
    if (!Array.isArray(rows) || rows.length === 0) {
        cliInfo('Custom agents: no suggestions in this period');
        return;
    }
    cliInfo('Custom agents:');
    for (const row of rows as CustomAgentRow[]) {
        cliInfo(
            `  ${row.agentName ?? '-'}: ${formatPercent(row.implementationRate)} — ${formatNumber(row.implemented)}/${formatNumber(row.sent)} implemented, ${formatNumber(row.notMeasured)} not measured, ${formatNumber(row.thumbsUp)} 👍 ${formatNumber(row.thumbsDown)} 👎`,
        );
    }
}

const MAX_CLI_TIMELINE_GROUPS = 12;

function printTimelineMarkers(
    metrics: Record<string, unknown>,
    failed: Set<string>,
): void {
    if (!('timelineMarkers' in metrics)) {
        return;
    }
    if (failed.has('timelineMarkers')) {
        cliInfo('Changes: unavailable');
        return;
    }
    const rows = metrics.timelineMarkers;
    if (!Array.isArray(rows) || rows.length === 0) {
        return;
    }
    cliInfo('Changes in this period:');
    const sorted = [...(rows as TimelineMarkerRow[])].sort((a, b) =>
        String(a.date ?? '').localeCompare(String(b.date ?? '')),
    );

    const groups: Array<{
        day: string;
        kind: string;
        title: string;
        rows: TimelineMarkerRow[];
    }> = [];
    const byKey = new Map<string, (typeof groups)[number]>();

    for (const row of sorted) {
        const day = typeof row.date === 'string' ? row.date.slice(0, 10) : '-';
        const kind = row.kind ?? '-';
        const title = row.title ?? '';
        const key = `${day}\0${kind}\0${title}`;
        const existing = byKey.get(key);
        if (existing) {
            existing.rows.push(row);
        } else {
            const group = { day, kind, title, rows: [row] };
            byKey.set(key, group);
            groups.push(group);
        }
    }

    const methodGroups = groups.filter((g) => g.kind === 'method');
    const otherGroups = groups.filter((g) => g.kind !== 'method');
    const otherLimit = Math.max(
        0,
        MAX_CLI_TIMELINE_GROUPS - methodGroups.length,
    );
    const kept = new Set<(typeof groups)[number]>([
        ...methodGroups,
        ...(otherLimit > 0 ? otherGroups.slice(-otherLimit) : []),
    ]);
    const hiddenEvents = otherGroups
        .slice(0, Math.max(0, otherGroups.length - otherLimit))
        .reduce((sum, g) => sum + g.rows.length, 0);

    for (const group of groups) {
        if (!kept.has(group)) {
            continue;
        }
        if (group.rows.length > 1) {
            cliInfo(
                `  ${group.day} [${group.kind}] ${group.title} (×${group.rows.length})`,
            );
            continue;
        }
        cliInfo(`  ${group.day} [${group.kind}] ${group.title}`);
        const details = Array.isArray(group.rows[0].details)
            ? group.rows[0].details
            : [];
        for (const detail of details) {
            cliInfo(chalk.dim(`      ${String(detail)}`));
        }
    }

    if (hiddenEvents > 0) {
        cliInfo(
            chalk.dim(
                `  ... and ${hiddenEvents} earlier ${hiddenEvents === 1 ? 'change' : 'changes'} (use --json for all)`,
            ),
        );
    }
}

function printKodusReview(
    metrics: Record<string, unknown>,
    failed: Set<string>,
): void {
    const weekly = (metrics.implementationRateWeekly ?? []) as Array<{
        sent?: number;
        implemented?: number;
        notImplementedThumbsDown?: number;
    }>;
    const totals = (Array.isArray(weekly) ? weekly : []).reduce<{
        sent: number;
        implemented: number;
        rejected: number;
    }>(
        (acc, row) => ({
            sent: acc.sent + (row.sent ?? 0),
            implemented: acc.implemented + (row.implemented ?? 0),
            rejected: acc.rejected + (row.notImplementedThumbsDown ?? 0),
        }),
        { sent: 0, implemented: 0, rejected: 0 },
    );
    const rate = totals.sent > 0 ? totals.implemented / totals.sent : null;
    // An API that does not compute the 👎 cut leaves the field out: then the
    // count is unknown, not zero, and the clause is left out as the web does.
    const thumbsDownKnown =
        Array.isArray(weekly) &&
        weekly.length > 0 &&
        weekly.every((row) => typeof row.notImplementedThumbsDown === 'number');
    // A failed series sums to zero: say it is unavailable instead.
    cliInfo(
        failed.has('implementationRateWeekly')
            ? 'Suggestions: unavailable'
            : `Suggestions: ${totals.sent} sent, ${totals.implemented} implemented (${formatPercent(rate)}), ${totals.sent - totals.implemented} not implemented` +
                  (thumbsDownKnown
                      ? `, of which ${totals.rejected} with 👎`
                      : ''),
    );

    const ignored = metrics.ignoredCriticals as { count?: number } | null;
    cliInfo(`Ignored criticals: ${formatNumber(ignored?.count)}`);

    const votes = metrics.negativeVoteRate as Highlight | null;
    cliInfo(
        `Feedback: ${formatNumber(votes?.currentPeriod?.thumbsUp)} 👍, ${formatNumber(votes?.currentPeriod?.thumbsDown)} 👎 (negative ${formatPercent(votes?.currentPeriod?.negativeRate)})${formatChange(votes)}`,
    );

    const operational = metrics.operationalMetrics as Highlight | null;
    if (operational?.currentPeriod) {
        const current = operational.currentPeriod;
        cliInfo(
            `Reviews: ${formatNumber(current.processedReviews)} on ${formatNumber(current.processedPRs)} PRs — ${formatPercent(current.successRate)} ok, ${formatPercent(current.errorRate)} error, ${formatPercent(current.skippedRate)} skipped`,
        );
    }

    const byCategory = (metrics.implementationRateByCategory ?? []) as Array<{
        category: string;
        rate?: number;
        sent?: number;
    }>;
    if (Array.isArray(byCategory) && byCategory.length > 0) {
        cliInfo('By category:');
        for (const row of byCategory) {
            cliInfo(
                `  ${row.category}: ${formatPercent(row.rate)} of ${formatNumber(row.sent)}`,
            );
        }
    }

    printCustomAgents(metrics, failed);
    printTimelineMarkers(metrics, failed);

    cliInfo(
        chalk.dim(
            `Tables: repositories ${countRows(metrics.repositoriesHealth)}, Kody Rules ${countRows(metrics.kodyRulesHealth)}. Use --json for every series.`,
        ),
    );
}

function printIntent(
    metrics: Record<string, unknown>,
    failed: Set<string>,
): void {
    if (failed.has('intent')) {
        cliInfo(
            chalk.yellow('Delivered-as-asked data is unavailable right now.'),
        );
        return;
    }
    const intent = metrics.intent as {
        pullRequests?: number;
        metRate?: number;
        previousMetRate?: number;
        notInTaskRate?: number;
        withoutTaskRate?: number;
        byAuthor?: Array<{
            author: string;
            pullRequests: number;
            metRate: number;
        }>;
        mostMissed?: Array<{ topic: unknown; pullRequests: number }>;
    } | null;
    if (!intent || !intent.pullRequests) {
        cliInfo(
            chalk.yellow(
                'No pull requests were checked against a task in this period.',
            ),
        );
        return;
    }
    cliInfo(
        `Pull requests checked: ${intent.pullRequests}, delivered as asked ${formatPercent(intent.metRate)} (previous ${formatPercent(intent.previousMetRate)})`,
    );
    cliInfo(
        `Not in the task ${formatPercent(intent.notInTaskRate)}, without a task ${formatPercent(intent.withoutTaskRate)}`,
    );
    for (const row of Array.isArray(intent.byAuthor) ? intent.byAuthor : []) {
        cliInfo(
            `  ${row.author}: ${row.pullRequests} PRs, ${formatPercent(row.metRate)} as asked`,
        );
    }
    cliInfo(
        chalk.dim(
            'Use --json for the most missed requirements and per-team rows.',
        ),
    );
}

function printCodeAreas(
    metrics: Record<string, unknown>,
    failed: Set<string>,
): void {
    if (failed.has('areaRiskMap')) {
        cliInfo(chalk.yellow('The code area map is unavailable right now.'));
        return;
    }
    const response = metrics.areaRiskMap as {
        rankedAreaPaths?: string[];
        map?: {
            directDirectories?: Array<{
                path: string;
                changedPrs: number;
                linkedBugFixPrs: number;
                titleBugFixPrs: number;
            }>;
        };
    } | null;
    const directories = response?.map?.directDirectories;
    const rankedPaths = response?.rankedAreaPaths;
    const byPath = new Map(
        (Array.isArray(directories) ? directories : []).map(
            (area) => [area.path, area] as const,
        ),
    );
    const ranked = (Array.isArray(rankedPaths) ? rankedPaths : [])
        .map((path) => byPath.get(path))
        .filter((area): area is NonNullable<typeof area> => !!area);

    if (ranked.length === 0) {
        cliInfo(chalk.yellow('No code areas mapped for this repository yet.'));
        return;
    }
    for (const area of ranked) {
        cliInfo(
            `${area.path}: ${area.changedPrs} PRs changed it, ${area.linkedBugFixPrs + area.titleBugFixPrs} bug fixes`,
        );
    }
}

function printResult(result: CockpitTabResult): void {
    const failed = new Set(Object.keys(result.errors));
    const scope = result.repository
        ? result.repository.fullName
        : 'all repositories';
    cliInfo(
        chalk.bold(
            `Cockpit · ${result.tab} · ${result.team.name} · ${scope} · ${result.range.startDate} → ${result.range.endDate}`,
        ),
    );

    if (result.tab === 'productivity') {
        printProductivity(result.metrics);
    } else if (result.tab === 'kodus-review') {
        printKodusReview(result.metrics, failed);
    } else if (result.tab === 'intent') {
        printIntent(result.metrics, failed);
    } else {
        printCodeAreas(result.metrics, failed);
    }

    if (failed.size > 0) {
        cliInfo(chalk.yellow(`Unavailable: ${[...failed].join(', ')}`));
    }
    if (result.hidden.length > 0) {
        cliInfo(
            chalk.dim(
                `Turned off in Cockpit settings: ${result.hidden.join(', ')}`,
            ),
        );
    }
}

export async function cockpitTabAction(
    tab: CockpitTab,
    options: CockpitCommandOptions,
): Promise<void> {
    try {
        const result = await cockpitService.getTab(tab, options);
        if (options.json) {
            cliInfo(JSON.stringify(result, null, 2));
            return;
        }
        printResult(result);
    } catch (error) {
        const normalized = normalizeCommandError(error);
        cliError(chalk.red(normalized.message));
        exitWithCode(normalized.exitCode);
    }
}

export function createCockpitCommand(): Command {
    const command = new Command('cockpit')
        .description(
            'Read the Cockpit dashboards of the web app (one subcommand per tab). Requires kodus auth login.',
        )
        .showHelpAfterError();

    for (const tab of Object.keys(TAB_DESCRIPTIONS) as CockpitTab[]) {
        command
            .command(tab)
            .description(TAB_DESCRIPTIONS[tab])
            .option(
                '--from <date>',
                'Start date YYYY-MM-DD (default: 15 days ago)',
            )
            .option('--to <date>', 'End date YYYY-MM-DD (default: today)')
            .option(
                '--repo <repository>',
                tab === 'code-areas'
                    ? 'Repository id or owner/name (default: the team’s first repository)'
                    : 'Repository id or owner/name (default: all repositories)',
            )
            .option(
                '--team <team>',
                'Team name or id (needed when the organization has more than one)',
            )
            .option('--json', 'Output the raw metrics as JSON')
            .action(async (options: CockpitCommandOptions) => {
                await cockpitTabAction(tab, options);
            });
    }

    return command;
}

export const cockpitCommand = createCockpitCommand();
