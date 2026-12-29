import type { NormalizedModel } from '@libs/llm/byok-config';
import { CreateSandboxParams } from '@libs/sandbox/domain/contracts/sandbox.provider';
import {
    CrossFileContextSnippet,
    RemoteCommands,
} from '@libs/code-review/infrastructure/adapters/services/collectCrossFileContexts.service';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import {
    DocumentationContextItem,
    Repository,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';

import {
    CodeReviewVersion,
    CodeSuggestion,
    CommentResult,
    ReviewModeResponse,
    ReviewOptions,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { IKodyRule } from '@libs/kodyRules/domain/interfaces/kodyRules.interface';
import {
    ISuggestion,
    ISuggestionByPR,
} from '@libs/platformData/domain/pullRequests/interfaces/pullRequests.interface';
import { FileChange } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import type { ImplementationUnmeasuredReason } from '@libs/platformData/domain/pullRequests/implementation-status';
import type { ChangedFilesSource } from './PullRequestManagerService.contract';

/** What one implementation check did: why it stopped early, how many
 *  suggestions it had to check, and what it persisted. */
export type ImplementationCheckResult = {
    skipped?: 'NO_SUGGESTIONS' | 'NO_RELEVANT_CHANGES';
    checked: number;
    /** Suggestions the model gave a verdict for. */
    decided: number;
    /** Suggestions whose stored status this check raised. */
    persisted: Partial<CodeSuggestion>[];
    unmeasured: { id: string; reason: ImplementationUnmeasuredReason }[];
};

/**
 * Contract for the service that handles code suggestions lifecycle,
 * including validation, filtering, and prioritization.
 */
export interface ISuggestionService {
    checkImplementedSuggestions(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        prNumber: number;
        changedFiles: Pick<FileChange, 'filename' | 'patch'>[];
        savedSuggestions: Partial<ISuggestion>[];
        diffSource?: ChangedFilesSource;
        /** Files the diff deleted: not in `changedFiles`, which leaves them out. */
        removedFiles?: string[];
        /** `_id` of the PR document the suggestions live in. */
        pullRequestId?: string;
    }): Promise<ImplementationCheckResult>;


    /**
     * Filters suggestions by review options configured by the user
     */
    filterCodeSuggestionsByReviewOptions(
        config: ReviewOptions,
        codeReviewComments: any,
    ): any;

    /**
     * Filters suggestions based on code diff to ensure relevance
     */
    filterSuggestionsCodeDiff(
        patchWithLinesStr: string,
        codeSuggestions: Partial<CodeSuggestion>[],
    ): Partial<CodeSuggestion>[];

    /**
     * Applies a safeguard filter to remove invalid suggestions
     */
    filterSuggestionsSafeGuard(
        organizationAndTeamData: OrganizationAndTeamData,
        prNumber: number,
        file: any,
        relevantContent: string,
        codeDiff: string,
        suggestions: Partial<CodeSuggestion>[],
        languageResultPrompt: string,
        reviewMode: ReviewModeResponse,
        byokConfig: NormalizedModel,
        crossFileSnippets?: CrossFileContextSnippet[],
        remoteCommands?: RemoteCommands,
        memories?: Array<Partial<IKodyRule>>,
        externalReferences?: unknown[],
        externalReferenceErrors?: unknown[] | string,
        getFreshCloneParams?: () => Promise<CreateSandboxParams>,
        documentationContext?: DocumentationContextItem[],
    ): Promise<any>;

    /**
     * Analyzes and assigns severity levels to code suggestions
     */
    analyzeSuggestionsSeverity(
        organizationAndTeamData: OrganizationAndTeamData,
        prNumber: number,
        codeSuggestions: Partial<CodeSuggestion>[],
        selectedCategories: ReviewOptions,
        codeReviewVersion?: CodeReviewVersion,
        byokConfig?: NormalizedModel,
    ): Promise<Partial<CodeSuggestion>[]>;

    /**
     * Normalizes suggestion labels to handle variations
     */
    normalizeLabel(label: string): string;

    /**
     * Calculates a priority score for a suggestion based on category and severity
     */
    calculateSuggestionRankScore(
        suggestion: Partial<CodeSuggestion>,
    ): Promise<number>;

    /**
     * Verifies which suggestions were sent as comments and updates their status
     */
    verifyIfSuggestionsWereSent(
        organizationAndTeamData: OrganizationAndTeamData,
        pullRequest: { number: number },
        sortedPrioritizedSuggestions: Partial<CodeSuggestion>[],
        commentResults: CommentResult[],
    ): Promise<Partial<CodeSuggestion>[]>;

    /**
     * Extracts repriorized suggestions from comment results and removes them from discarded suggestions.
     * This prevents duplicate saves when a fallback suggestion replaces a failed prioritized suggestion.
     */
    extractRepriorizedSuggestions(
        commentResults: CommentResult[],
        discardedSuggestions: Partial<CodeSuggestion>[],
    ): {
        repriorizedSuggestions: Partial<CodeSuggestion>[];
        filteredDiscardedSuggestions: Partial<CodeSuggestion>[];
    };

    /**
     * Transforms comment results to PR level suggestions
     */
    transformCommentResultsToPrLevelSuggestions(
        commentResults: CommentResult[],
    ): ISuggestionByPR[];

    /**
     * Filters persisted review suggestions to only those whose provider comments
     * are still active in the current review iteration.
     */
    filterActiveReviewSuggestions<
        T extends { comment?: { id?: number | string } },
    >(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
        platformType: PlatformType;
        suggestions: T[];
    }): Promise<T[]>;

    /**
     * Resolves comments on the platform (GitHub, etc.) for implemented suggestions
     */
    resolveImplementedSuggestionsOnPlatform(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
        platformType: PlatformType;
    }): Promise<void>;
}

export const SUGGESTION_SERVICE_TOKEN = 'SUGGESTION_SERVICE_TOKEN';
