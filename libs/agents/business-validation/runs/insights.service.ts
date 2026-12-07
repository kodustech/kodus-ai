import { Injectable } from '@nestjs/common';

import {
    type BusinessLogicStatus,
    type IntentCockpit,
    summarizeIntent,
    summarizeStatus,
} from './insights';
import {
    type IntentBucket,
    type IntentPullRequest,
    pullRequestsIn,
} from './intent-pull-requests';
import {
    type PullRequestBusinessLogic,
    pullRequestView,
} from './pull-request-view';
import {
    type ValidationRunRecord,
    ValidationRunRepository,
} from './validation-run.repository';

const DAY_MS = 24 * 60 * 60 * 1000;

/** What the Business Logic card and the Cockpit read from recorded runs. */
@Injectable()
export class BusinessLogicInsightsService {
    constructor(private readonly runs: ValidationRunRepository) {}

    /** The last 30 days, for the settings card. */
    async status(
        organizationId: string,
        filter: { teamId?: string; repositoryId?: string } = {},
    ): Promise<BusinessLogicStatus> {
        const since = new Date(Date.now() - 30 * DAY_MS);
        const scope = {
            teamId: filter.teamId,
            repositoryIds: filter.repositoryId
                ? [filter.repositoryId]
                : undefined,
        };
        const [latest, signals] = await Promise.all([
            this.runs.latestPerPullRequest(
                organizationId,
                { from: since },
                scope,
            ),
            this.runs.statusSignals(organizationId, since, scope),
        ]);
        return summarizeStatus(uniqueNewestFirst([...latest, ...signals]));
    }

    async intent(
        organizationId: string,
        range: {
            startDate: Date;
            endDate: Date;
            teamId?: string;
            /** Only these repositories; all the caller can read when absent. */
            repositoryIds?: string[];
            /** The repository the Cockpit's picker chose. */
            repositoryName?: string;
        },
    ): Promise<IntentCockpit & { previousMetRate?: number }> {
        const span = range.endDate.getTime() - range.startDate.getTime();
        const scope = {
            teamId: range.teamId,
            repositoryIds: range.repositoryIds,
            repositoryName: range.repositoryName,
        };
        const [current, previous] = await Promise.all([
            this.runs.latestPerPullRequest(
                organizationId,
                { from: range.startDate, to: range.endDate },
                scope,
                { verdictsOnly: true, standing: true },
            ),
            this.runs.latestPerPullRequest(
                organizationId,
                {
                    from: new Date(range.startDate.getTime() - span),
                    to: new Date(range.startDate.getTime() - 1),
                },
                scope,
                { verdictsOnly: true, standing: true },
            ),
        ]);
        const summary = summarizeIntent(current);
        const before = summarizeIntent(previous);
        return {
            ...summary,
            ...(before.metRate !== undefined
                ? { previousMetRate: before.metRate }
                : {}),
        };
    }

    /** The pull requests behind one of the Cockpit's numbers, over the same range and scope. */
    async intentPullRequests(
        organizationId: string,
        range: {
            startDate: Date;
            endDate: Date;
            teamId?: string;
            repositoryIds?: string[];
            repositoryName?: string;
        },
        bucket: IntentBucket,
    ): Promise<{ pullRequests: IntentPullRequest[]; total: number }> {
        const runs = await this.runs.latestPerPullRequest(
            organizationId,
            { from: range.startDate, to: range.endDate },
            {
                teamId: range.teamId,
                repositoryIds: range.repositoryIds,
                repositoryName: range.repositoryName,
            },
            { verdictsOnly: true, standing: true },
        );
        return pullRequestsIn(runs, bucket);
    }

    /** The PR's current Business Logic result, for its page in Kodus (#2763). */
    async pullRequest(params: {
        organizationId: string;
        repositoryId: string;
        pullRequestNumber: number;
    }): Promise<PullRequestBusinessLogic | undefined> {
        return pullRequestView(await this.runs.forPullRequestView(params));
    }

    /** A PR's runs, newest first: what support reads to answer "why didn't it validate?" (UC-43). */
    async pullRequestRuns(params: {
        organizationId: string;
        repositoryId: string;
        pullRequestNumber: number;
    }): Promise<ValidationRunRecord[]> {
        return this.runs.forPullRequest(params);
    }
}

/** Runs once each (the card reads two overlapping queries), newest first. */
function uniqueNewestFirst(runs: ValidationRunRecord[]): ValidationRunRecord[] {
    const byId = new Map(runs.map((run) => [run.id, run]));
    return [...byId.values()].sort(
        (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
    );
}
