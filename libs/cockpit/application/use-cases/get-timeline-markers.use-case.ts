import { Inject, Injectable } from '@nestjs/common';

import {
    CODE_REVIEW_SETTINGS_LOG_REPOSITORY_TOKEN,
    ICodeReviewSettingsLogRepository,
} from '@libs/ee/codeReviewSettingsLog/domain/contracts/codeReviewSettingsLog.repository.contract';
import { ICodeReviewSettingsLog } from '@libs/ee/codeReviewSettingsLog/domain/interfaces/codeReviewSettingsLog.interface';
import { ConnectionAccessService } from '@libs/identity/infrastructure/adapters/services/permissions/connection-access.service';

import {
    COCKPIT_REVIEW_ANALYTICS_SERVICE_TOKEN,
    ICockpitReviewAnalyticsService,
} from '../../domain/contracts/cockpit-review-analytics.service.contract';
import { CockpitRangeQuery, TimelineMarker } from '../../domain/types';

export const IMPLEMENTATION_CHECK_V1_TITLE =
    'Implementation check v1 (decides from what each suggestion asked)';
export const IMPLEMENTATION_CHECK_V2_TITLE =
    'Implementation check v2 (reads files at both commits after a base merge)';

/**
 * Audit entries about people and access, not about how Kody reviews: they
 * would name other members and say nothing about the rate.
 */
const NOT_REVIEW_CONFIG = [
    /^User /,
    /^Repository Access /,
    /^CLI Key /,
    /^Auto-Join /,
    /^Timezone /,
];

const EMAIL = /[^\s"'()<>,;:]+@[^\s"'()<>,;:]+\.[^\s"'()<>,;:]+/g;

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Points on the Cockpit timeline where what the implementation rate measures
 * changed: when we changed the check (method), and when the organization
 * changed its review setup (config, from the settings audit log).
 */
@Injectable()
export class GetTimelineMarkersUseCase {
    constructor(
        @Inject(COCKPIT_REVIEW_ANALYTICS_SERVICE_TOKEN)
        private readonly reviewAnalytics: ICockpitReviewAnalyticsService,
        @Inject(CODE_REVIEW_SETTINGS_LOG_REPOSITORY_TOKEN)
        private readonly settingsLog: ICodeReviewSettingsLogRepository,
        private readonly connectionAccess: ConnectionAccessService,
    ) {}

    /**
     * `viewer` is the member reading the Cockpit. One granted only some of
     * the workspace's Git connections gets only their repository's own
     * changes: an organization-level entry can name repositories of other
     * connections or settings above them, which the audit screen hides from
     * them too.
     */
    async execute(
        q: CockpitRangeQuery,
        viewer?: Parameters<ConnectionAccessService['restrictionFor']>[0],
    ): Promise<TimelineMarker[]> {
        const from = new Date(
            DATE_ONLY.test(q.startDate)
                ? `${q.startDate}T00:00:00.000Z`
                : q.startDate,
        );
        // A date-only end covers that whole day.
        const to = new Date(
            DATE_ONLY.test(q.endDate)
                ? `${q.endDate}T23:59:59.999Z`
                : q.endDate,
        );

        const [methodDates, logs, repositoryIds, restriction] =
            await Promise.all([
                this.reviewAnalytics.getImplementationCheckMethodDates(
                    q.organizationId,
                ),
                this.settingsLog.findByOrganizationInRange(
                    q.organizationId,
                    from,
                    to,
                ),
                q.repository
                    ? this.repositoryIdsNamed(q.organizationId, q.repository)
                    : Promise.resolve(null),
                viewer
                    ? this.connectionAccess.restrictionFor(viewer)
                    : Promise.resolve(null),
            ]);
        const ownChangesOnly = restriction !== null;

        const inWindow = (date: Date) =>
            !Number.isNaN(date.getTime()) && date >= from && date <= to;

        const markers: TimelineMarker[] = [];

        for (const [iso, title] of [
            [methodDates.v1, IMPLEMENTATION_CHECK_V1_TITLE],
            [methodDates.v2, IMPLEMENTATION_CHECK_V2_TITLE],
        ] as const) {
            if (!iso || !inWindow(new Date(iso))) continue;
            markers.push({
                date: new Date(iso).toISOString(),
                kind: 'method',
                title,
                details: [],
            });
        }

        for (const entity of logs ?? []) {
            const log: ICodeReviewSettingsLog =
                typeof (entity as any)?.toJson === 'function'
                    ? (entity as any).toJson()
                    : (entity as unknown as ICodeReviewSettingsLog);
            if (ownChangesOnly && !log?.repository?.id) continue;
            const marker = this.configMarker(log, repositoryIds);
            if (marker && inWindow(new Date(marker.date))) {
                markers.push(marker);
            }
        }

        return markers.sort((a, b) => a.date.localeCompare(b.date));
    }

    private configMarker(
        log: ICodeReviewSettingsLog,
        repositoryIds: Set<string> | null,
    ): TimelineMarker | null {
        if (!log?.createdAt) return null;

        // Narrowed to a repository: its own changes and the ones above it.
        if (
            repositoryIds &&
            log.repository?.id &&
            !repositoryIds.has(String(log.repository.id))
        ) {
            return null;
        }

        const changes = (log.changedData ?? []).filter(
            (c) =>
                !NOT_REVIEW_CONFIG.some((re) =>
                    re.test(c?.actionDescription ?? ''),
                ),
        );
        if (changes.length === 0) return null;

        const titles = [
            ...new Set(
                changes
                    .map((c) => c.actionDescription)
                    .filter((t): t is string => Boolean(t)),
            ),
        ];
        const scope = log.directory?.path ?? log.repository?.name ?? null;
        const title =
            (titles.length > 0 ? titles.join(', ') : `Settings ${log.action}`) +
            (scope ? ` (${scope})` : '');

        return {
            date: new Date(log.createdAt).toISOString(),
            kind: 'config',
            title,
            details: changes
                .flatMap((c) => String(c.description ?? '').split('\n'))
                .map((line) => this.withoutPeople(line))
                .filter(Boolean),
        };
    }

    /** Drops who made the change: the marker says what changed, not who. */
    private withoutPeople(line: string): string {
        return line
            .replace(/^User \S+ /, '')
            .replace(EMAIL, '[redacted]')
            .replace(/^- /, '')
            .trim()
            .replace(/^./, (c) => c.toUpperCase());
    }

    private async repositoryIdsNamed(
        organizationId: string,
        repository: string,
    ): Promise<Set<string>> {
        const names =
            await this.reviewAnalytics.getRepositoryNames(organizationId);
        return new Set(
            [...names.entries()]
                .filter(([, name]) => name === repository)
                .map(([id]) => id),
        );
    }
}
