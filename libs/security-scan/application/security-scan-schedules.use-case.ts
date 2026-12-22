import { CloudConnections, resolveCloud } from './cloud-connections';
import { selection } from '../domain/scan-analyses';
import {
    cloudTargetKey,
    isCloudTarget,
    isCloudTargetId,
} from '../domain/cloud-target';

/**
 * A repository's deep scan on a clock: daily or weekly, within a spend limit,
 * incremental by default, so each run pays only for what changed since the
 * last. Due schedules are claimed one by one (an instance that moves a
 * schedule's next run first is the one that starts it), so the cron can run
 * on every API instance without starting a scan twice.
 */
import {
    BadRequestException,
    ForbiddenException,
    HttpException,
    HttpStatus,
    Inject,
    Injectable,
    NotFoundException,
} from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import {
    USER_SERVICE_TOKEN,
    type IUsersService,
} from '@libs/identity/domain/user/contracts/user.service.contract';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';
import type { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';

import type { SecurityScanMode } from '../domain/coverage-ledger';
import {
    nextRunAt,
    SCAN_CADENCES,
    type ScanCadence,
    type ScheduleErrorCode,
    type SecurityScanSchedule,
} from '../domain/scan-schedule';
import type { SecurityScanBudget } from '../domain/security-scan.types';
import {
    ISecurityScanScheduleRepository,
    SECURITY_SCAN_SCHEDULE_REPOSITORY_TOKEN,
} from '../infrastructure/security-scan-schedule.repository';
import { DEEP_SCAN_NOT_ENABLED_MESSAGE, DeepScanGate } from './deep-scan.gate';
import { GetSecurityScansUseCase } from './get-security-scans.use-case';
import {
    REPOSITORY_REQUIRED_MESSAGE,
    StartSecurityScanUseCase,
} from './start-security-scan.use-case';

const logger = createLogger('SecurityScanSchedules');

export const SCHEDULE_NOT_FOUND_MESSAGE =
    'This repository has no deep scan schedule.';

export const CREATOR_ACCESS_LOST_MESSAGE =
    'The person who created this schedule no longer has access to scan this repository. Ask a Repository Admin to save the schedule again.';

/** The person who saved the schedule can no longer start its scan: the run is skipped. */
export class CreatorAccessLostError extends ForbiddenException {
    constructor() {
        super(CREATOR_ACCESS_LOST_MESSAGE);
    }
}

export const CLOUD_CREATOR_ACCESS_LOST_MESSAGE =
    "The person who created this schedule no longer manages this team's cloud connections. Ask someone who does to save the schedule again.";

export class CloudCreatorAccessLostError extends ForbiddenException {
    constructor() {
        super(CLOUD_CREATOR_ACCESS_LOST_MESSAGE);
    }
}

/** How long a run that found no room waits before trying again. */
const BUSY_RETRY_MS = 30 * 60 * 1000;

/**
 * Why a run found no room, said in our words: a refusal that waiting beats,
 * by its status. The exception's own text is not stored.
 */
export const BUSY_REASONS: ReadonlyMap<number, string> = new Map([
    [
        HttpStatus.TOO_MANY_REQUESTS,
        "The organization's running deep scans are at their limit.",
    ],
    [HttpStatus.CONFLICT, 'This repository is already being scanned.'],
    [
        HttpStatus.SERVICE_UNAVAILABLE,
        'The deep scan workers are not taking scans right now.',
    ],
]);

/** Most scheduled scans one cron run starts; the rest stay due for the next. */
export const MAX_SCHEDULED_STARTS_PER_RUN = 20;

export interface SaveScheduleInput {
    organizationAndTeamData: OrganizationAndTeamData;
    /** Left out, a Cloud-only schedule scans the team's cloud accounts. */
    repositoryId?: string;
    cadence: ScanCadence;
    budget: SecurityScanBudget;
    mode?: SecurityScanMode;
    modelId?: string;
    /** Omitted: the schedule keeps its state (a new one starts enabled). */
    enabled?: boolean;
    includeLinkedRepositories?: boolean;
    businessPolicies?: string[];
    customInstructions?: string;
    contextProfile?: string;
    analyses?: import('../domain/scan-analyses').Analysis[];
    /** It repeats a scan just started: a new schedule's first run counts from it. */
    afterScan?: boolean;
    requestedBy?: { userId?: string; email?: string };
}

const repositoryIdentity = (repository: {
    platform: string;
    host: string;
    id: string;
}) => `${repository.platform}|${repository.host}|${repository.id}`;

function requireScheduleBudget(budget: SecurityScanBudget) {
    if (budget?.maxUsd === undefined && budget?.maxTokens === undefined) {
        throw new BadRequestException(
            'A scheduled scan needs a spend limit: each run stops there.',
        );
    }
}

@Injectable()
export class SecurityScanSchedulesUseCase {
    constructor(
        @Inject(SECURITY_SCAN_SCHEDULE_REPOSITORY_TOKEN)
        private readonly schedules: ISecurityScanScheduleRepository,
        private readonly startSecurityScan: StartSecurityScanUseCase,
        private readonly deepScanGate: DeepScanGate,
        private readonly scans: GetSecurityScansUseCase,
        private readonly cloudConnections?: CloudConnections,
        @Inject(USER_SERVICE_TOKEN)
        private readonly users?: IUsersService,
        private readonly authorization?: AuthorizationService,
    ) {}

    /**
     * A schedule keeps starting scans as the person who saved it: that
     * person must still be in the organization and still allowed to scan the
     * repository. Schedules from before the creator was recorded stay
     * unchecked.
     */
    private async requireCreatorAccess(schedule: SecurityScanSchedule) {
        const userId = schedule.createdBy?.userId;
        if (!userId || !this.users || !this.authorization) return;
        const owner = await this.users.findOne({
            uuid: userId,
            organization: { uuid: schedule.organizationId },
        });
        const cloud = isCloudTarget(schedule.repository);
        const allowed =
            !!owner &&
            (await this.authorization.check({
                user: owner.toObject(),
                ...(cloud
                    ? {
                          action: Action.Manage,
                          resource: ResourceType.PluginSettings,
                      }
                    : {
                          action: Action.Create,
                          resource: ResourceType.SecurityScan,
                          repoIds: [schedule.repository.id],
                      }),
            }));
        if (!allowed)
            throw cloud
                ? new CloudCreatorAccessLostError()
                : new CreatorAccessLostError();
    }

    /**
     * The organization's schedules, within the repositories the caller sees,
     * matched on platform, host and id as the scans listing is: an id alone
     * can name a repository on another server. The schedule of a team's
     * cloud accounts is listed only to who manages them.
     */
    async list(
        organizationId: string,
        visibleRepositoryIds?: string[],
        cloudAccounts = false,
    ): Promise<SecurityScanSchedule[]> {
        const [all, scope] = await Promise.all([
            this.schedules.list(organizationId),
            this.scans.repositoryScope(organizationId, visibleRepositoryIds),
        ]);
        const visible = scope && new Set(scope.map(repositoryIdentity));
        return all.filter((s) =>
            isCloudTarget(s.repository)
                ? cloudAccounts
                : !visible || visible.has(repositoryIdentity(s.repository)),
        );
    }

    /** The schedule's target: the team's cloud accounts, or a repository of it. */
    private targetKey(
        orgTeam: OrganizationAndTeamData,
        repositoryId: string | undefined,
    ) {
        return repositoryId === undefined ||
            isCloudTargetId(repositoryId, orgTeam.teamId)
            ? cloudTargetKey(orgTeam.teamId)
            : this.startSecurityScan.repositoryKeyOf(orgTeam, repositoryId);
    }

    async save(
        input: SaveScheduleInput,
        now = new Date(),
    ): Promise<SecurityScanSchedule> {
        if (!SCAN_CADENCES.includes(input.cadence)) {
            throw new BadRequestException(
                `cadence must be one of ${SCAN_CADENCES.join(', ')}.`,
            );
        }
        const { contextProfile, code, inventory } = selection(input);
        if (input.repositoryId === undefined && (code || inventory)) {
            throw new BadRequestException(REPOSITORY_REQUIRED_MESSAGE);
        }
        requireScheduleBudget(input.budget);
        // Refused now, as a run would refuse it: a limit the model cannot be
        // held to, or a picked model that is gone.
        await this.startSecurityScan.scanModelFor(
            input.organizationAndTeamData,
            input.budget,
            input.modelId,
        );
        const repositoryKey = await this.targetKey(
            input.organizationAndTeamData,
            input.repositoryId,
        );
        // An edit is not a new run: the next run is left untouched while the
        // cadence is the same (not even written, so a time the cron moved in
        // between stays), and a new cadence counts from the last run (a
        // weekly one, a week after it).
        const existing = await this.schedules.find(
            input.organizationAndTeamData.organizationId,
            repositoryKey,
        );
        const otherOwner =
            existing?.createdBy?.userId &&
            existing.createdBy.userId !== input.requestedBy?.userId;
        if (input.includeLinkedRepositories && !input.requestedBy?.userId) {
            throw new BadRequestException(
                'A linked repository schedule needs an owner.',
            );
        }
        if (
            input.includeLinkedRepositories &&
            !existing?.includeLinkedRepositories &&
            otherOwner
        ) {
            throw new ForbiddenException(
                'Only the schedule owner can opt in to linked repository review.',
            );
        }
        if (contextProfile && otherOwner)
            throw new ForbiddenException(
                'Only the schedule owner can enable application context.',
            );
        await resolveCloud(
            contextProfile,
            input.organizationAndTeamData,
            repositoryKey,
            input.requestedBy?.userId,
            this.cloudConnections,
        );
        const next =
            existing && existing.cadence === input.cadence
                ? undefined
                : nextRunAt(
                      input.cadence,
                      now,
                      existing?.lastRunAt
                          ? new Date(existing.lastRunAt)
                          : input.afterScan
                            ? now
                            : undefined,
                  ).toISOString();
        return this.schedules.save(
            input.organizationAndTeamData.organizationId,
            repositoryKey,
            {
                teamId: input.organizationAndTeamData.teamId,
                cadence: input.cadence,
                budget: input.budget,
                mode: input.mode ?? 'incremental',
                modelId: input.modelId,
                ...(input.analyses && { analyses: input.analyses }),
                ...(input.businessPolicies && {
                    businessPolicies: input.businessPolicies.map((p) =>
                        p.trim(),
                    ),
                }),
                ...(input.customInstructions !== undefined && {
                    customInstructions: input.customInstructions.trim(),
                }),
                contextProfile: input.analyses
                    ? (contextProfile ?? '')
                    : (input.contextProfile ?? undefined),
                // Another editor saving the current opt-in must not re-enable
                // a schedule whose owner switched it off after the read.
                includeLinkedRepositories:
                    input.includeLinkedRepositories && otherOwner
                        ? undefined
                        : input.includeLinkedRepositories,
                // Omitted, the stored state stays (editing a paused schedule
                // does not resume it); a new schedule starts enabled.
                enabled: input.enabled,
                nextRunAt: next,
                // Opting in writes the owner in the same conditional write:
                // the store matches only a schedule this user owns, or one
                // with no owner, so a schedule deleted and recreated, or
                // claimed by someone else, since the read is never opted in
                // under an identity that did not authorize it.
                createdBy:
                    existing?.createdBy?.userId &&
                    !(
                        (input.includeLinkedRepositories || contextProfile) &&
                        !otherOwner
                    )
                        ? undefined
                        : input.requestedBy,
            },
        );
    }

    /**
     * Pauses or resumes a schedule without touching its settings. Resumed, it
     * runs at its next time from now, not at once for the run it missed.
     */
    async setEnabled(
        organizationAndTeamData: OrganizationAndTeamData,
        repositoryId: string,
        enabled: boolean,
        now = new Date(),
    ): Promise<SecurityScanSchedule> {
        const repositoryKey = await this.targetKey(
            organizationAndTeamData,
            repositoryId,
        );
        const organizationId = organizationAndTeamData.organizationId;
        const current = await this.schedules.find(
            organizationId,
            repositoryKey,
        );
        if (!current) {
            throw new NotFoundException(SCHEDULE_NOT_FOUND_MESSAGE);
        }
        const updated = await this.schedules.setEnabled(
            organizationId,
            repositoryKey,
            enabled,
            enabled ? nextRunAt(current.cadence, now) : undefined,
        );
        if (!updated) {
            throw new NotFoundException(SCHEDULE_NOT_FOUND_MESSAGE);
        }
        return updated;
    }

    async remove(
        organizationAndTeamData: OrganizationAndTeamData,
        repositoryId: string,
    ): Promise<boolean> {
        const repositoryKey = await this.targetKey(
            organizationAndTeamData,
            repositoryId,
        );
        return this.schedules.remove(
            organizationAndTeamData.organizationId,
            repositoryKey,
        );
    }

    /**
     * Starts the scans due at `now`. Each schedule is claimed first (its next
     * run moved forward): one another instance claimed is skipped, and a
     * start that fails says why on the schedule instead of retrying it every
     * minute. Returns how many scans started.
     */
    async runDue(now = new Date()): Promise<number> {
        const due = await this.schedules.findDue(
            now,
            MAX_SCHEDULED_STARTS_PER_RUN,
        );
        let started = 0;
        for (const schedule of due) {
            // Counted from the run starting now: a weekly one comes back a
            // week later, also after its first run.
            const next = nextRunAt(schedule.cadence, now, now);
            if (
                !(await this.schedules.claim(
                    schedule.uuid,
                    schedule.nextRunAt,
                    next,
                ))
            ) {
                continue;
            }
            const lastRunAt = now.toISOString();
            try {
                if (
                    !(await this.deepScanGate.isEnabledFor(
                        schedule.organizationId,
                    ))
                ) {
                    throw new BadRequestException(
                        DEEP_SCAN_NOT_ENABLED_MESSAGE,
                    );
                }
                await this.requireCreatorAccess(schedule);
                // Earlier inventory schedules could be saved without a model budget.
                requireScheduleBudget(schedule.budget);
                if (schedule.contextProfile && !schedule.createdBy?.userId)
                    throw new BadRequestException(
                        'Application scans require an owner.',
                    );
                const scan = await this.startSecurityScan.execute({
                    organizationAndTeamData: {
                        organizationId: schedule.organizationId,
                        teamId: schedule.teamId,
                    },
                    ...(!isCloudTarget(schedule.repository) && {
                        repositoryId: schedule.repository.id,
                    }),
                    budget: schedule.budget,
                    mode: schedule.mode,
                    modelId: schedule.modelId,
                    scheduleId: schedule.uuid,
                    ...(schedule.businessPolicies?.length && {
                        businessPolicies: schedule.businessPolicies,
                    }),
                    ...(schedule.customInstructions && {
                        customInstructions: schedule.customInstructions,
                    }),
                    ...(schedule.analyses && { analyses: schedule.analyses }),
                    ...(schedule.includeLinkedRepositories && {
                        includeLinkedRepositories: true,
                    }),
                    ...(schedule.contextProfile && {
                        contextProfile: schedule.contextProfile,
                    }),
                    requestedBy: schedule.createdBy ?? { email: 'schedule' },
                });
                await this.schedules.recordRun(schedule.uuid, {
                    lastRunAt,
                    lastScanId: scan.uuid,
                });
                started++;
            } catch (error) {
                // No room now (the organization's share of running scans is
                // taken, this repository is being scanned, or the workers are
                // between deploys): the run waits
                // a little and tries again instead of losing its turn, or the
                // same schedules would lose it every day.
                const busy =
                    error instanceof HttpException
                        ? error.getStatus() === HttpStatus.CONFLICT &&
                          isCloudTarget(schedule.repository)
                            ? 'These cloud accounts are already being scanned.'
                            : BUSY_REASONS.get(error.getStatus())
                        : undefined;
                const retryAt = new Date(now.getTime() + BUSY_RETRY_MS);
                if (busy && retryAt < next) {
                    const deferred = await this.schedules
                        .claim(schedule.uuid, next.toISOString(), retryAt)
                        .catch(() => false);
                    if (deferred) {
                        await this.schedules
                            .recordError(
                                schedule.uuid,
                                `${busy} It tries again at ${retryAt.toISOString().slice(11, 16)} UTC.`,
                            )
                            .catch(() => undefined);
                        continue;
                    }
                }
                // Said to the person who set it: a model or a repository no
                // longer there.
                const message =
                    error instanceof HttpException
                        ? error.message
                        : 'The scheduled scan could not start. It runs again at its next time.';
                await this.schedules
                    .recordRun(schedule.uuid, {
                        lastRunAt,
                        lastError: message,
                        lastErrorCode:
                            error instanceof CreatorAccessLostError ||
                            error instanceof CloudCreatorAccessLostError
                                ? ('creator-access-lost' as ScheduleErrorCode)
                                : ('start-failed' as ScheduleErrorCode),
                    })
                    .catch(() => undefined);
                logger.warn({
                    message: 'Scheduled deep scan did not start',
                    context: SecurityScanSchedulesUseCase.name,
                    error,
                    metadata: {
                        organizationId: schedule.organizationId,
                        repositoryId: schedule.repository.id,
                        scheduleId: schedule.uuid,
                        ...(schedule.analyses && {
                            analyses: schedule.analyses,
                        }),
                    },
                });
            }
        }
        return started;
    }
}
