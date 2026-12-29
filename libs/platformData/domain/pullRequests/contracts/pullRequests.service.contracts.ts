import type {
    SuggestionWrite,
    UpdateSuggestionOptions,
} from '@libs/platformData/domain/pullRequests/interfaces/pullRequests.interface';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';

import { IPullRequestsRepository } from './pullRequests.repository';
import { PullRequestsEntity } from '../entities/pullRequests.entity';
import {
    ICommit,
    IPullRequests,
    IPullRequestUser,
    IPullRequestUserMapping,
    ISuggestion,
    ISuggestionByPR,
} from '../interfaces/pullRequests.interface';

export type SaveDataStructureOptions = {
    /** The review's save: keep the stored status, merged and closedAt. */
    keepStoredState?: boolean;
    filesUnchanged?: boolean;
    /**
     * The files and commits could not be read (the code host refused the
     * credential): the record is marked until an event writes them.
     */
    filesPending?: boolean;
    /**
     * The event is an explicit reopen (GitHub/Forgejo `reopened`, GitLab
     * `reopen`): written as open when the provider cannot be read.
     */
    reopened?: boolean;
    /** Told how many file writes the bulk write rejected; the save still
     *  returns the PR. */
    onWriteErrors?: (count: number) => void;
};

export const PULL_REQUESTS_SERVICE_TOKEN = Symbol.for('PullRequestsService');

export interface IPullRequestsService extends IPullRequestsRepository {
    create(
        suggestion: Omit<IPullRequests, 'uuid'>,
    ): Promise<PullRequestsEntity>;

    findById(uuid: string): Promise<PullRequestsEntity | null>;
    findOne(
        filter?: Partial<IPullRequests>,
        projection?: Record<string, 0 | 1>,
    ): Promise<PullRequestsEntity | null>;
    find(filter?: Partial<IPullRequests>): Promise<PullRequestsEntity[]>;

    updateSuggestion(
        suggestionId: string,
        updateData: Partial<ISuggestion>,
        organizationAndTeamData: OrganizationAndTeamData,
        options?: UpdateSuggestionOptions,
    ): Promise<PullRequestsEntity | null>;

    updateSuggestionsOfPullRequest(
        writes: SuggestionWrite[],
        organizationAndTeamData: OrganizationAndTeamData,
        options: { pullRequestId?: string; projection?: string[] },
    ): Promise<PullRequestsEntity | null>;

    aggregateAndSaveDataStructure(
        pullRequest: any,
        repository: any,
        changedFiles: Array<any>,
        prioritizedSuggestions: Partial<ISuggestion>[],
        unusedSuggestions: Partial<ISuggestion>[],
        platformType: string,
        organizationAndTeamData: OrganizationAndTeamData,
        commits: ICommit[],
        prLevelSuggestions?: ISuggestionByPR[],
        options?: SaveDataStructureOptions,
    ): Promise<IPullRequests | null>;

    /** Whether the stored pull request was saved without its files. */
    hasPendingFiles(
        pullRequestNumber: number,
        repository: { id?: string | number; name?: string },
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<boolean>;

    extractUser(
        data: any,
        organizationAndTeamData: OrganizationAndTeamData,
        platformType: PlatformType,
        prNumber: number,
    ): Promise<IPullRequestUser | null>;
    extractUsers(
        data: any,
        organizationAndTeamData: OrganizationAndTeamData,
        platformType: PlatformType,
        prNumber: number,
    ): Promise<Array<IPullRequestUser>>;

    addPrLevelSuggestions(
        pullRequestNumber: number,
        repositoryId: string,
        repositoryName: string,
        prLevelSuggestions: ISuggestionByPR[],
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<PullRequestsEntity | null>;

    findManyByNumbersAndRepositoryIds(
        criteria: Array<{
            number: number;
            repositoryId: string;
        }>,
        organizationId: string,
    ): Promise<PullRequestsEntity[]>;

    /**
     * PERF: Batch fetch PRs by organization and PR numbers only.
     * Used for token usage by developer queries where repositoryId is not available.
     * Returns only fields needed for developer mapping (number, user, organizationId).
     */
    findManyByNumbers(
        prNumbers: number[],
        organizationId: string,
    ): Promise<IPullRequestUserMapping[]>;

    findOpenPullRequestKeysOpenedSince(
        since: string,
        organizationId: string,
        repositoryIds?: string[],
    ): Promise<Array<{ number: number; repositoryId: string }>>;
    findPullRequestAuthorsOpenedSince(
        since: string,
        organizationId: string,
        repositoryIds: string[],
    ): Promise<Array<{ id: string; name: string; username: string }>>;
    hasStoredPullRequests(
        organizationId: string,
        repositoryIds: string[],
    ): Promise<boolean>;
    findPullRequestAuthorLabelsByIds(
        organizationId: string,
        userIds: string[],
    ): Promise<Array<{ id: string; name: string; username: string }>>;
    // Keys of open PRs, optionally only those with an unresolved delivered
    // suggestion. `truncated` = more than `limit` exist; the keys are partial.
    findOpenPullRequestKeys(
        organizationId: string,
        repositoryIds: string[] | undefined,
        opts: { unresolvedOnly?: boolean; limit: number },
    ): Promise<{
        keys: Array<{ number: number; repositoryId: string }>;
        truncated: boolean;
    }>;
    findDistinctAuthorsByRepositoryIds(
        organizationId: string,
        repositoryIds: string[] | undefined,
        search?: string,
        limit?: number,
    ): Promise<
        Array<{
            id: string;
            name: string;
            username: string;
            count: number;
        }>
    >;
    countDeliveredPullRequests(
        organizationId: string,
        repositoryIds: string[] | undefined,
        opts: {
            severities?: string[];
            authorEmail?: string;
            unresolvedOnly?: boolean;
            openOnly?: boolean;
        },
    ): Promise<number>;
    /**
     * Pull requests an author opened in the organization, counting no further
     * than `limit`: callers that only tell 0, 1 and "more" apart stop there.
     */
    countByAuthor(
        organizationId: string,
        authorId: string,
        limit: number,
    ): Promise<number>;
    /** PR numbers of one repository — see the repository contract. */
    findNumbersByRepositoryId(
        organizationId: string,
        repositoryId: string,
        until?: Date,
    ): Promise<number[]>;
}
