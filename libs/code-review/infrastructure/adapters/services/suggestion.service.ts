import { hostCommentKey } from '@libs/code-review/domain/approval/own-change-request';
import { createLogger } from '@libs/core/log/logger';
import { LLM_TASK, type NormalizedModel } from '@libs/llm/byok-config';
import { Inject, Injectable } from '@nestjs/common';
import { PermissionValidationService } from '@libs/ee/shared/services/permissionValidation.service';

import { IAIAnalysisService } from '@libs/code-review/domain/contracts/AIAnalysisService.contract';
import { CreateSandboxParams } from '@libs/sandbox/domain/contracts/sandbox.provider';
import {
    ImplementationCheckResult,
    ISuggestionService,
} from '@libs/code-review/domain/contracts/SuggestionService.contract';
import {
    CrossFileContextSnippet,
    RemoteCommands,
} from '@libs/code-review/infrastructure/adapters/services/collectCrossFileContexts.service';
import {
    CodeReviewVersion,
    CodeSuggestion,
    CommentResult,
    FileChange,
    ReviewModeResponse,
    ReviewOptions,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import {
    IPullRequestsService,
    PULL_REQUESTS_SERVICE_TOKEN,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';
import {
    DeliveryStatus,
    isDeliveredForMeasurement,
} from '@libs/platformData/domain/pullRequests/enums/deliveryStatus.enum';
import { ImplementationStatus } from '@libs/platformData/domain/pullRequests/enums/implementationStatus.enum';
import { PriorityStatus } from '@libs/platformData/domain/pullRequests/enums/priorityStatus.enum';
import {
    ISuggestion,
    ISuggestionByPR,
    SuggestionWrite,
    UpdateSuggestionOptions,
} from '@libs/platformData/domain/pullRequests/interfaces/pullRequests.interface';
import {
    groupImplementationStatus,
    problemWithoutLocations,
    suggestionLocations,
    type SuggestionLocation,
} from '@libs/code-review/infrastructure/agents/engine/suggestion-locations';
import { narrowPatchToLines } from './implementation-check-patches';
import {
    countByReason,
    IMPLEMENTATION_CHECK_VERSION,
    ImplementationCheckRecord,
    type ImplementationUnmeasuredReason,
    normalizeImplementationStatus,
    raisesImplementationStatus,
    resolvesSuggestionThread,
    statusesAtOrAbove,
} from '@libs/platformData/domain/pullRequests/implementation-status';
import { structuredCallAnswerTokens } from '@libs/llm/structured-review-call';
import { slotContextWindow } from '@libs/llm/slot-window';
import { estimateTextTokens } from '@libs/llm/token-estimate';
import {
    prompt_checkSuggestionImplementation,
    type ImplementationCheckSuggestion,
} from '@libs/common/utils/prompts';
import type { ChangedFilesSource } from '@libs/code-review/domain/contracts/PullRequestManagerService.contract';
import pLimit from 'p-limit';

/**
 * Share of the model's context window one file's prompt may take when the
 * slot sets no answer limit: the rest is kept for the answer.
 */
const IMPLEMENTATION_CHECK_PROMPT_SHARE = 0.75;
/** Files of one PR checked at the same time. */
const IMPLEMENTATION_CHECK_CONCURRENCY = 4;
/** Suggestion writes of one check in flight at the same time. */
const IMPLEMENTATION_CHECK_WRITE_CONCURRENCY = 5;

import { LabelType } from '@libs/common/utils/codeManagement/labels';
import { SeverityLevel } from '@libs/common/utils/enums/severityLevel.enum';
import { extractLinesFromUnifiedDiff } from '@libs/common/utils/patch';
import { LLM_ANALYSIS_SERVICE_TOKEN } from './llmAnalysis.service';

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { CacheService } from '@libs/core/cache/cache.service';
import {
    DocumentationContextItem,
    Repository,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { IKodyRule } from '@libs/kodyRules/domain/interfaces/kodyRules.interface';
import { PullRequestReviewComment } from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { PullRequestsEntity } from '@libs/platformData/domain/pullRequests/entities/pullRequests.entity';

/** MongoDB: an update path runs through a field that is not an object. */
const MONGO_PATH_NOT_VIABLE = 28;

@Injectable()
export class SuggestionService implements ISuggestionService {
    private readonly logger = createLogger(SuggestionService.name);
    constructor(
        @Inject(LLM_ANALYSIS_SERVICE_TOKEN)
        private readonly aiAnalysisService: IAIAnalysisService,
        @Inject(PULL_REQUESTS_SERVICE_TOKEN)
        private readonly pullRequestService: IPullRequestsService,
        private readonly codeManagementService: CodeManagementService,
        private readonly cacheService: CacheService,
        private readonly permissionValidationService: PermissionValidationService,
    ) {}

    /**
     * The implementation check after a push: for each delivered suggestion not
     * yet implemented whose file changed, asks the model (one call per file,
     * on that file's patch) whether the push made the change it asked for. A
     * verdict only ever raises the stored status; a suggestion the check could
     * not decide is recorded as unmeasured, never as not implemented. The
     * processor and the implementation-check eval both enter here.
     */
    public async checkImplementedSuggestions({
        organizationAndTeamData,
        prNumber,
        changedFiles,
        savedSuggestions,
        diffSource = 'incremental',
        removedFiles = [],
        pullRequestId,
    }: {
        organizationAndTeamData: OrganizationAndTeamData;
        prNumber: number;
        changedFiles: Pick<FileChange, 'filename' | 'patch'>[];
        savedSuggestions: Partial<ISuggestion>[];
        diffSource?: ChangedFilesSource;
        /** Files the diff deleted: not in `changedFiles`, which leaves them out. */
        removedFiles?: string[];
        /** `_id` of the PR document the suggestions live in. */
        pullRequestId?: string;
    }): Promise<ImplementationCheckResult> {
        const candidates = savedSuggestions.filter(
            (s) =>
                s.id &&
                isDeliveredForMeasurement(s.deliveryStatus) &&
                normalizeImplementationStatus(s.implementationStatus) !==
                    ImplementationStatus.IMPLEMENTED,
        );
        const empty = { persisted: [], decided: 0, unmeasured: [] };

        if (!candidates.length) {
            return { skipped: 'NO_SUGGESTIONS', checked: 0, ...empty };
        }

        const patches = new Map(changedFiles.map((f) => [f.filename, f.patch]));
        const removed = new Set(removedFiles);

        // A suggestion may stand for several locations ("Also found in").
        // Each one is read on its own file, and the ones an earlier check
        // found fixed are not read again: this diff no longer shows them.
        const groups = candidates.map((suggestion) => {
            // A comment with no file of its own is not checked, as before. Nor
            // is a Kody Rule that names a file but cites no line: that shape is
            // a rule about the PR itself, routed PR-level (#2420), and judging
            // it against a file's diff measures something the comment never
            // pointed at. `0` is no line either - the routing stage and the
            // merge stage both read the field as falsy, so this check has to.
            const lineLessRule =
                suggestion.label === 'kody_rules' &&
                !suggestion.relevantLinesStart;
            const locations =
                suggestion.relevantFile && !lineLessRule
                    ? suggestionLocations(suggestion)
                    : [];
            const fixed = new Set(
                locations.length > 1
                    ? (suggestion.implementationCheck?.implementedLocations ??
                          [])
                    : [],
            );
            // A deleted file takes the problem in it along. Only a group
            // counts it: a suggestion on one file was never checked that way.
            const grouped = locations.length > 1;
            return {
                suggestion,
                locations,
                fixed,
                changed: locations.filter(
                    (location) =>
                        !fixed.has(location.key) &&
                        (patches.has(location.file) ||
                            (grouped && removed.has(location.file))),
                ),
                // Every location already stored as fixed while the status
                // stayed below: the write that raises it did not land. It is
                // decided again from what is stored, with nothing to read.
                settled:
                    grouped &&
                    locations.every((location) => fixed.has(location.key)),
            };
        });
        const groupsOnChangedFiles = groups.filter(
            (g) => g.changed.length || g.settled,
        );
        const onChangedFiles = groupsOnChangedFiles.map((g) => g.suggestion);

        if (!onChangedFiles.length) {
            return {
                skipped: 'NO_RELEVANT_CHANGES',
                checked: candidates.length,
                ...empty,
            };
        }

        type LocationAsk = {
            group: (typeof groups)[number];
            location: SuggestionLocation;
            asked: ImplementationCheckSuggestion;
        };
        const unmeasured: ImplementationCheckResult['unmeasured'] = [];
        const verdicts: { id: string; status: ImplementationStatus }[] = [];
        // A group is decided when it is written: from the locations stored
        // by then, not from the ones this check loaded.
        const groupChecks: {
            id: string;
            locations: SuggestionLocation[];
            fixedBefore: ReadonlySet<string>;
            fixedNow: string[];
            partial: boolean;
            undecided: boolean;
            reason: ImplementationUnmeasuredReason;
        }[] = [];
        const byFile = new Map<string, LocationAsk[]>();
        // What this check learned about each location, by the id it was asked under.
        const answers = new Map<
            string,
            | { status: ImplementationStatus }
            | { reason: ImplementationUnmeasuredReason }
        >();
        const askIdOf = (
            group: (typeof groups)[number],
            location: SuggestionLocation,
        ) =>
            location.own
                ? group.suggestion.id
                : `${group.suggestion.id}#${group.locations.indexOf(location)}`;

        for (const group of groupsOnChangedFiles) {
            const s = group.suggestion;
            for (const location of group.changed) {
                const askId = askIdOf(group, location);
                if (removed.has(location.file)) {
                    answers.set(askId, {
                        status: ImplementationStatus.IMPLEMENTED,
                    });
                    continue;
                }
                // Only the changes since the last review say what the developer
                // did; the whole PR's diff holds the code the suggestion was about.
                if (
                    diffSource === 'full' ||
                    diffSource === 'none' ||
                    !patches.get(location.file)
                ) {
                    answers.set(askId, { reason: 'diff_unavailable' });
                    continue;
                }
                const problem = s.suggestionContent || s.fullExplanation || '';
                byFile.set(location.file, [
                    ...(byFile.get(location.file) || []),
                    {
                        group,
                        location,
                        asked: location.own
                            ? {
                                  id: askId,
                                  relevantLinesStart: s.relevantLinesStart,
                                  relevantLinesEnd: s.relevantLinesEnd,
                                  // What the developer read in the comment.
                                  problem:
                                      group.locations.length > 1
                                          ? problemWithoutLocations(problem)
                                          : problem,
                                  existingCode: s.existingCode,
                                  improvedCode: s.improvedCode,
                              }
                            : {
                                  // The code quoted in the comment is the
                                  // kept location's, not this one's.
                                  id: askId,
                                  relevantLinesStart: location.start,
                                  relevantLinesEnd: location.end,
                                  problem: problemWithoutLocations(problem),
                              },
                    },
                ]);
            }
        }

        if (byFile.size) {
            const byokConfig =
                await this.permissionValidationService.resolveTaskSlot(
                    organizationAndTeamData,
                    LLM_TASK.codeReview,
                );
            // The smaller of the slot's and its fallback's window (LLM.run
            // re-sends the call to the fallback), else the env model's, less
            // the answer the call declares on either (a structured call: no
            // thinking by default), else the quarter of the window it always
            // kept.
            const window = slotContextWindow(byokConfig ?? undefined);
            const answerTokens =
                (await structuredCallAnswerTokens(byokConfig ?? undefined)) ??
                Math.ceil(window * (1 - IMPLEMENTATION_CHECK_PROMPT_SHARE));
            const maxPromptTokens = Math.max(0, window - answerTokens);

            const requests = [...byFile].map(([filename, asks]) => ({
                file: { filename, patch: patches.get(filename) },
                asked: asks.map((ask) => ask.asked),
            }));

            // Counted at its worst: 3 characters a token let a dense patch
            // (an SVG, a fixture: ~1.2 a token) through at less than half
            // its size (#2233).
            const fits = (
                file: { filename: string; patch: string },
                asked: ImplementationCheckSuggestion[],
            ) =>
                estimateTextTokens(
                    prompt_checkSuggestionImplementation({
                        file,
                        suggestions: asked,
                    }),
                    { worstCase: true },
                ) <= maxPromptTokens;

            const files = requests.flatMap(({ file, asked }) => {
                if (fits(file, asked))
                    return [{ file, asked, narrowed: false }];
                // Too big whole: the hunks near the lines the suggestions
                // were left on still say what the push did about them.
                const near = narrowPatchToLines(
                    file.patch,
                    asked
                        .filter((a) => a.relevantLinesStart)
                        .map((a) => ({
                            start: a.relevantLinesStart,
                            end: a.relevantLinesEnd,
                        })),
                );
                const narrowed = near && { ...file, patch: near };
                if (narrowed && fits(narrowed, asked)) {
                    return [{ file: narrowed, asked, narrowed: true }];
                }
                for (const { id } of asked) {
                    answers.set(id, { reason: 'diff_too_large' });
                }
                return [];
            });

            const limit = pLimit(IMPLEMENTATION_CHECK_CONCURRENCY);
            const settled = await Promise.allSettled(
                files.map(({ file, asked }) =>
                    limit(() =>
                        this.aiAnalysisService.checkSuggestionImplementation({
                            organizationAndTeamData,
                            prNumber,
                            byokConfig,
                            file,
                            suggestions: asked,
                        }),
                    ),
                ),
            );

            settled.forEach((outcome, i) => {
                const {
                    file: { filename },
                    asked,
                    narrowed,
                } = files[i];
                if (outcome.status === 'fulfilled') {
                    for (const { id, status } of outcome.value.verdicts) {
                        // A cut patch shows the hunks near the lines the
                        // suggestion was left on, which earlier pushes may
                        // have moved: a fix it shows counts, a fix it does
                        // not show may lie in the hunks it left out.
                        const seen =
                            normalizeImplementationStatus(status) !==
                            ImplementationStatus.NOT_IMPLEMENTED;
                        answers.set(
                            id,
                            narrowed && !seen
                                ? { reason: 'diff_too_large' }
                                : { status },
                        );
                    }
                    for (const { id, reason } of outcome.value.unmeasured) {
                        answers.set(id, { reason });
                    }
                    return;
                }
                this.logger.error({
                    message: `Implementation check call failed for a file of PR#${prNumber}`,
                    context: SuggestionService.name,
                    error: outcome.reason,
                    metadata: {
                        organizationAndTeamData,
                        prNumber,
                        file: filename,
                        suggestions: asked.length,
                    },
                });
                for (const { id } of asked) {
                    answers.set(id, { reason: 'llm_error' });
                }
            });
        }

        // One verdict per suggestion, from what was learned of its locations.
        for (const group of groupsOnChangedFiles) {
            const { id } = group.suggestion;
            const read = group.changed.map((location) => ({
                location,
                answer: answers.get(askIdOf(group, location)),
            }));
            const undecided = read.find(
                ({ answer }) => !answer || 'reason' in answer,
            );
            const reason =
                undecided?.answer && 'reason' in undecided.answer
                    ? undecided.answer.reason
                    : 'omitted';
            const statusOf = (answer: (typeof read)[number]['answer']) =>
                answer && 'status' in answer ? answer.status : undefined;

            if (group.locations.length === 1) {
                const status = statusOf(read[0]?.answer);
                if (status) verdicts.push({ id, status });
                else unmeasured.push({ id, reason });
                continue;
            }

            groupChecks.push({
                id,
                locations: group.locations,
                fixedBefore: group.fixed,
                fixedNow: read
                    .filter(
                        ({ answer }) =>
                            statusOf(answer) ===
                            ImplementationStatus.IMPLEMENTED,
                    )
                    .map(({ location }) => location.key),
                partial: read.some(
                    ({ answer }) =>
                        statusOf(answer) ===
                        ImplementationStatus.PARTIALLY_IMPLEMENTED,
                ),
                undecided: !!undecided,
                reason,
            });
        }

        const byId = new Map(onChangedFiles.map((s) => [s.id, s]));
        const checkedAt = new Date().toISOString();
        const persisted: Partial<CodeSuggestion>[] = [];
        // Only whether a write matched matters here, never the PR document.
        const write = (
            id: string,
            data: Partial<ISuggestion>,
            options?: Omit<
                UpdateSuggestionOptions,
                'returnDocument' | 'projection'
            >,
        ) =>
            this.pullRequestService.updateSuggestion(
                id,
                data,
                organizationAndTeamData,
                { ...options, returnDocument: false, pullRequestId },
            );
        // The record field by field: replacing the whole record would drop
        // the locations another check of the group stored meanwhile.
        const recordFields = (
            fields: Partial<ImplementationCheckRecord>,
        ): Partial<ISuggestion> =>
            Object.fromEntries(
                Object.entries(fields).map(([key, value]) => [
                    `implementationCheck.${key}`,
                    value,
                ]),
            ) as Partial<ISuggestion>;
        const unmeasuredFields = (
            reason: ImplementationCheckRecord['reason'],
        ) =>
            recordFields({
                checkedAt,
                version: IMPLEMENTATION_CHECK_VERSION,
                outcome: 'unmeasured',
                reason,
            });
        const LOCATIONS_FIELD = 'implementationCheck.implementedLocations';
        const groupVerdicts: typeof verdicts = [];
        const groupUnmeasured: typeof unmeasured = [];
        const writes = pLimit(IMPLEMENTATION_CHECK_WRITE_CONCURRENCY);
        const decideGroup = (
            group: (typeof groupChecks)[number],
            storedLocations: string[],
        ) => {
            const known = new Set([
                ...group.fixedBefore,
                ...group.fixedNow,
                ...storedLocations,
            ]);
            return groupImplementationStatus({
                locations: group.locations,
                fixed: new Set(
                    group.locations
                        .map((location) => location.key)
                        .filter((key) => known.has(key)),
                ),
                partial: group.partial,
                undecided: group.undecided,
            });
        };
        const raiseOf = (id: string, status: ImplementationStatus) =>
            raisesImplementationStatus(
                byId.get(id)?.implementationStatus,
                status,
            )
                ? {
                      raise: {
                          status,
                          notIn: statusesAtOrAbove(status),
                          updatedAt: checkedAt,
                      },
                  }
                : {};

        // The whole check in at most two updates of the PR document: one adds
        // the locations found fixed and reads back what is stored, one writes
        // every record. One write per suggestion rewrote a large document
        // hundreds of times, and parallel writes to it conflicted and retried.
        const writeInOneUpdate = async () => {
            const storedLocations = new Map<string, string[]>();
            if (groupChecks.length) {
                const stored =
                    await this.pullRequestService.updateSuggestionsOfPullRequest(
                        groupChecks.map((group) => ({
                            id: group.id,
                            addToSet: { [LOCATIONS_FIELD]: group.fixedNow },
                        })),
                        organizationAndTeamData,
                        {
                            pullRequestId,
                            projection: [
                                'files.suggestions.id',
                                `files.suggestions.${LOCATIONS_FIELD}`,
                            ],
                        },
                    );
                for (const s of stored?.files?.flatMap(
                    (file) => file.suggestions ?? [],
                ) ?? []) {
                    if (s?.id) {
                        storedLocations.set(
                            s.id,
                            s.implementationCheck?.implementedLocations ?? [],
                        );
                    }
                }
            }

            const batch: SuggestionWrite[] = [];
            const decided: typeof verdicts = [];
            const undecided: typeof unmeasured = [];
            for (const group of groupChecks) {
                const locations = storedLocations.get(group.id) ?? [];
                const status = decideGroup(group, locations);
                // Locations only grow: if another check added some since they
                // were read, the record is its to write, not this stale one.
                const locationsSize = locations.length;
                if (!status) {
                    undecided.push({ id: group.id, reason: group.reason });
                    batch.push({
                        id: group.id,
                        locationsSize,
                        set: recordFields({
                            checkedAt,
                            version: IMPLEMENTATION_CHECK_VERSION,
                            outcome: 'unmeasured',
                            reason: group.reason,
                        }),
                    });
                    continue;
                }
                decided.push({ id: group.id, status });
                batch.push({
                    id: group.id,
                    locationsSize,
                    set: recordFields({
                        checkedAt,
                        version: IMPLEMENTATION_CHECK_VERSION,
                        outcome: 'decided',
                        verdict: status,
                    }),
                    unset: ['implementationCheck.reason'],
                    ...raiseOf(group.id, status),
                });
            }
            for (const { id, status } of verdicts) {
                batch.push({
                    id,
                    set: {
                        implementationCheck: {
                            checkedAt,
                            version: IMPLEMENTATION_CHECK_VERSION,
                            outcome: 'decided',
                            verdict: status,
                        },
                    },
                    ...raiseOf(id, status),
                });
            }
            // Only the fields this outcome owns: the stored verdict stays
            // whatever it is now, even if another check wrote it meanwhile.
            for (const { id, reason } of unmeasured) {
                batch.push({ id, set: unmeasuredFields(reason) });
            }

            const raising = batch.filter(
                (
                    write,
                ): write is SuggestionWrite &
                    Required<Pick<SuggestionWrite, 'raise'>> => !!write.raise,
            );
            const written =
                await this.pullRequestService.updateSuggestionsOfPullRequest(
                    batch,
                    organizationAndTeamData,
                    {
                        pullRequestId,
                        // Whether a raise applied is read from what it wrote.
                        projection: raising.length
                            ? [
                                  'files.suggestions.id',
                                  'files.suggestions.implementationStatus',
                                  'files.suggestions.updatedAt',
                              ]
                            : [],
                    },
                );
            const after = new Map(
                (
                    written?.files?.flatMap((file) => file.suggestions ?? []) ??
                    []
                )
                    .filter((s) => s?.id)
                    .map((s) => [s.id, s]),
            );
            for (const { id, raise } of raising) {
                const stored = after.get(id);
                if (
                    stored?.implementationStatus === raise.status &&
                    stored?.updatedAt &&
                    new Date(stored.updatedAt).getTime() ===
                        new Date(raise.updatedAt).getTime()
                ) {
                    persisted.push({ id, implementationStatus: raise.status });
                }
            }
            groupVerdicts.push(...decided);
            groupUnmeasured.push(...undecided);
        };

        const writeOneByOne = () =>
            Promise.all([
                ...groupChecks.map((group) =>
                    writes(async () => {
                        try {
                            // Adds what this check found fixed to what is stored and
                            // reads it all back, in one write.
                            const stored =
                                await this.pullRequestService.updateSuggestion(
                                    group.id,
                                    {},
                                    organizationAndTeamData,
                                    {
                                        pullRequestId,
                                        addToSet: {
                                            [LOCATIONS_FIELD]: group.fixedNow,
                                        },
                                        // Only what the group is decided from comes back.
                                        projection: [
                                            'files.suggestions.id',
                                            `files.suggestions.${LOCATIONS_FIELD}`,
                                        ],
                                    },
                                );
                            const storedLocations =
                                stored?.files
                                    ?.flatMap((file) => file.suggestions ?? [])
                                    .find((s) => s.id === group.id)
                                    ?.implementationCheck
                                    ?.implementedLocations ?? [];
                            const status = decideGroup(group, storedLocations);
                            // As in the single update: written only while no
                            // other check added locations since they were read.
                            const implementedLocationsSize =
                                storedLocations.length;
                            if (!status) {
                                groupUnmeasured.push({
                                    id: group.id,
                                    reason: group.reason,
                                });
                                await write(
                                    group.id,
                                    recordFields({
                                        checkedAt,
                                        version: IMPLEMENTATION_CHECK_VERSION,
                                        outcome: 'unmeasured',
                                        reason: group.reason,
                                    }),
                                    { implementedLocationsSize },
                                );
                                return;
                            }
                            groupVerdicts.push({ id: group.id, status });
                            const record = recordFields({
                                checkedAt,
                                version: IMPLEMENTATION_CHECK_VERSION,
                                outcome: 'decided',
                                verdict: status,
                            });
                            const unset = ['implementationCheck.reason'];
                            if (
                                raisesImplementationStatus(
                                    byId.get(group.id)?.implementationStatus,
                                    status,
                                ) &&
                                (await write(
                                    group.id,
                                    {
                                        ...record,
                                        implementationStatus: status,
                                        updatedAt: checkedAt,
                                    },
                                    {
                                        implementationStatusNotIn:
                                            statusesAtOrAbove(status),
                                        unset,
                                        implementedLocationsSize,
                                    },
                                ))
                            ) {
                                persisted.push({
                                    id: group.id,
                                    implementationStatus: status,
                                });
                                return;
                            }
                            await write(group.id, record, {
                                unset,
                                implementedLocationsSize,
                            });
                        } catch (error) {
                            // Only a record the store cannot extend (stored as
                            // null or a non-object) is left behind, so the other
                            // suggestions are still written and resolved. Any
                            // other failure may pass on a retry: it fails the
                            // check, as it did before groups were checked.
                            if (
                                (error as { code?: number })?.code !==
                                MONGO_PATH_NOT_VIABLE
                            ) {
                                throw error;
                            }
                            this.logger.error({
                                message: `Implementation check could not record a grouped suggestion of PR#${prNumber}`,
                                context: SuggestionService.name,
                                error,
                                metadata: {
                                    organizationAndTeamData,
                                    prNumber,
                                    suggestionId: group.id,
                                },
                            });
                        }
                    }),
                ),
                ...verdicts.map(({ id, status }) =>
                    writes(async () => {
                        const record: ImplementationCheckRecord = {
                            checkedAt,
                            version: IMPLEMENTATION_CHECK_VERSION,
                            outcome: 'decided',
                            verdict: status,
                        };
                        if (
                            raisesImplementationStatus(
                                byId.get(id)?.implementationStatus,
                                status,
                            )
                        ) {
                            const raised = await write(
                                id,
                                {
                                    implementationStatus: status,
                                    implementationCheck: record,
                                    updatedAt: checkedAt,
                                },
                                {
                                    implementationStatusNotIn:
                                        statusesAtOrAbove(status),
                                },
                            );
                            if (raised) {
                                persisted.push({
                                    id,
                                    implementationStatus: status,
                                });
                                return;
                            }
                        }
                        await write(id, { implementationCheck: record });
                    }),
                ),
                ...unmeasured.map(({ id, reason }) =>
                    writes(async () => {
                        try {
                            await write(id, unmeasuredFields(reason));
                        } catch (error) {
                            if (
                                (error as { code?: number })?.code !==
                                MONGO_PATH_NOT_VIABLE
                            ) {
                                throw error;
                            }
                            // A record stored as null holds no verdict to
                            // keep: it is replaced whole, but only while it is
                            // still null, so one another check wrote stays.
                            const replaced = await write(
                                id,
                                {
                                    implementationCheck: {
                                        checkedAt,
                                        version: IMPLEMENTATION_CHECK_VERSION,
                                        outcome: 'unmeasured',
                                        reason,
                                    },
                                },
                                { implementationCheckIsNull: true },
                            );
                            // Another check wrote a record in between: this
                            // outcome goes on top of it, field by field.
                            if (!replaced) {
                                await write(id, unmeasuredFields(reason));
                            }
                        }
                    }),
                ),
            ]);

        try {
            await writeInOneUpdate();
        } catch (error) {
            // A record stored as null cannot take a field: the single update
            // fails whole, so each suggestion is written alone, and the one
            // that cannot be is left behind as before.
            if ((error as { code?: number })?.code !== MONGO_PATH_NOT_VIABLE) {
                throw error;
            }
            persisted.length = 0;
            groupVerdicts.length = 0;
            groupUnmeasured.length = 0;
            await writeOneByOne();
        }
        verdicts.push(...groupVerdicts);
        unmeasured.push(...groupUnmeasured);

        const tally = (values: string[]) =>
            values.reduce<Record<string, number>>(
                (acc, v) => ({ ...acc, [v]: (acc[v] || 0) + 1 }),
                {},
            );
        this.logger.log({
            message: `Implementation check for PR#${prNumber}: ${verdicts.length} decided, ${persisted.length} raised, ${unmeasured.length} unmeasured`,
            context: SuggestionService.name,
            metadata: {
                organizationAndTeamData,
                prNumber,
                diffSource,
                candidates: candidates.length,
                onChangedFiles: onChangedFiles.length,
                files: byFile.size,
                decided: tally(verdicts.map((v) => v.status)),
                raised: persisted.length,
                unmeasured: countByReason(unmeasured),
            },
        });

        return {
            checked: candidates.length,
            decided: verdicts.length,
            persisted,
            unmeasured,
        };
    }

    /**
     * Normalizes label strings for consistent matching
     */
    public normalizeLabel(label: string): string {
        return (label || '').toLowerCase().replace(/\s+/g, '_');
    }

    /**
     * Filters suggestions based on user-selected review options
     */
    public filterCodeSuggestionsByReviewOptions(config, codeReviewComments) {
        const filteredSuggestions = codeReviewComments?.codeSuggestions?.filter(
            (suggestion) => {
                const normalizedLabel = this.normalizeLabel(suggestion.label);
                return config?.[normalizedLabel] === true;
            },
        );

        return {
            codeSuggestions: filteredSuggestions,
        };
    }

    /**
     * Filters suggestions to only include those that are relevant to changed lines in the diff.
     * A suggestion is kept if there's ANY overlap between its line range and the diff's visible lines.
     *
     * Uses the standard interval overlap formula:
     * Two ranges [A.start, A.end] and [B.start, B.end] overlap if:
     * A.start <= B.end AND B.start <= A.end
     */
    public filterSuggestionsCodeDiff(
        patchWithLinesStr: string,
        codeSuggestions: Partial<CodeSuggestion>[],
    ) {
        const visibleRanges = extractLinesFromUnifiedDiff(patchWithLinesStr);

        return codeSuggestions?.filter((suggestion) => {
            const suggestionStart = suggestion?.relevantLinesStart;
            const suggestionEnd = suggestion?.relevantLinesEnd;

            // Skip suggestions with invalid line ranges
            if (suggestionStart == null || suggestionEnd == null) {
                return false;
            }

            // Check if suggestion overlaps with any visible range in the diff
            return visibleRanges.some(
                (range) =>
                    suggestionStart <= range.end &&
                    suggestionEnd >= range.start,
            );
        });
    }

    /**
     * Applies a safeguard filter using AI to verify suggestions are valid
     */
    public async filterSuggestionsSafeGuard(
        organizationAndTeamData: OrganizationAndTeamData,
        prNumber: number,
        file: any,
        relevantContent: string,
        codeDiff: string,
        suggestions: any[],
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
    ) {
        if (!suggestions?.length) {
            return suggestions;
        }

        return this.aiAnalysisService.filterSuggestionsSafeGuard(
            organizationAndTeamData,
            prNumber,
            file,
            relevantContent,
            codeDiff,
            suggestions,
            languageResultPrompt,
            reviewMode,
            byokConfig,
            crossFileSnippets,
            remoteCommands,
            memories,
            externalReferences,
            externalReferenceErrors,
            getFreshCloneParams,
            documentationContext,
        );
    }

    /**
     * Combines suggestions with their severity levels
     * @private
     */
    private mergeSuggestionsWithSeverity(
        organizationAndTeamData: OrganizationAndTeamData,
        prNumber: number,
        suggestions: Partial<CodeSuggestion>[],
        severityLevels: Partial<CodeSuggestion>[],
    ): Partial<CodeSuggestion>[] {
        try {
            if (!suggestions?.length) {
                return [];
            }

            // Create lookup map for O(1) access instead of O(n) find per iteration
            const severityMap = new Map(
                severityLevels?.map((level) => [level.id, level.severity]) ??
                    [],
            );

            return suggestions.map((suggestion) => {
                const severity = severityMap.get(suggestion.id) || 'medium';

                if (!severityMap.has(suggestion.id)) {
                    this.logger.warn({
                        message: `Suggestion severity not found in severity levels`,
                        context: SuggestionService.name,
                        metadata: {
                            suggestionId: suggestion.id,
                            suggestionLabel: suggestion.label,
                            prNumber,
                            organizationAndTeamData,
                        },
                    });
                }

                return {
                    ...suggestion,
                    severity,
                };
            });
        } catch (error) {
            this.logger.error({
                message: `Failed to merge suggestions with severity levels for PR#${prNumber}`,
                context: SuggestionService.name,
                error: error,
                metadata: {
                    suggestionsCount: suggestions?.length,
                    severityLevelsCount: severityLevels?.length,
                    organizationAndTeamData,
                    prNumber: prNumber,
                },
            });

            // Em caso de erro, retorna as sugestões com severidade padrão
            return suggestions.map((suggestion) => {
                const defaultSeverity = suggestion?.severity || 'medium';

                this.logger.warn({
                    message: `Suggestion received default severity due to error in merge process`,
                    context: SuggestionService.name,
                    metadata: {
                        suggestionId: suggestion.id,
                        suggestionLabel: suggestion.label,
                        prNumber,
                        organizationAndTeamData,
                    },
                });

                return {
                    ...suggestion,
                    severity: defaultSeverity,
                };
            });
        }
    }

    /**
     * Analyzes and assigns severity levels to code suggestions
     * @public
     */
    public async analyzeSuggestionsSeverity(
        organizationAndTeamData: OrganizationAndTeamData,
        prNumber: number,
        codeSuggestions: CodeSuggestion[],
        selectedCategories: ReviewOptions,
        codeReviewVersion: CodeReviewVersion,
        byokConfig?: NormalizedModel,
    ) {
        try {
            if (!codeSuggestions?.length) {
                return [];
            }

            if (codeReviewVersion === CodeReviewVersion.v2) {
                return codeSuggestions;
            }

            const result =
                await this.aiAnalysisService.severityAnalysisAssignment(
                    organizationAndTeamData,
                    prNumber,
                    codeSuggestions,
                    byokConfig,
                );

            const suggestionsWithSeverity = this.mergeSuggestionsWithSeverity(
                organizationAndTeamData,
                prNumber,
                codeSuggestions,
                result,
            );

            const suggestionsLog = suggestionsWithSeverity?.map(
                (suggestion) => ({
                    id: suggestion?.id,
                    category: suggestion?.label,
                    severity: suggestion?.severity,
                    filePath: suggestion?.relevantFile,
                }),
            );

            this.logger.log({
                message: `Suggestions analyzed with severity for PR#${prNumber}`,
                context: SuggestionService.name,
                metadata: {
                    organizationAndTeamData,
                    suggestions: suggestionsLog,
                    prNumber: prNumber,
                },
            });

            return suggestionsWithSeverity;
        } catch (error) {
            this.logger.log({
                message: `Failed to analyze suggestions severity for PR#${prNumber}`,
                context: SuggestionService.name,
                error: error,
                metadata: {
                    suggestionsCount: codeSuggestions?.length,
                    organizationAndTeamData,
                    prNumber: prNumber,
                },
            });
        }
    }

    /**
     * Calculates a priority score for a suggestion based on category and severity
     * @public
     */
    public async calculateSuggestionRankScore(
        suggestion: Partial<CodeSuggestion>,
    ): Promise<number> {
        const categoryWeights = {
            kody_rules: 100,
            deterministic: 100,
            breaking_changes: 100,
            security: 50,
            potential_issues: 40,
            error_handling: 30,
            performance_and_optimization: 25,
            maintainability: 20,
            refactoring: 15,
            code_style: 10,
            documentation_and_comments: 5,
        };

        const severityModifiers = {
            critical: 50,
            high: 30,
            medium: 20,
            low: 10,
        };

        const categoryWeight = categoryWeights[suggestion.label] || 0;
        const severityModifier = severityModifiers[suggestion.severity] || 0;

        return categoryWeight + severityModifier;
    }

    /**
     * Verifies which suggestions were sent as comments and updates their status
     * @public
     */
    public async verifyIfSuggestionsWereSent(
        organizationAndTeamData: OrganizationAndTeamData,
        pullRequest: { number: number },
        sortedPrioritizedSuggestions: Partial<CodeSuggestion>[],
        commentResults: CommentResult[],
    ): Promise<Partial<CodeSuggestion>[]> {
        try {
            const suggestionsWithStatus = sortedPrioritizedSuggestions?.map(
                (suggestion) => {
                    const commentResult = commentResults?.find(
                        (result) => result?.comment?.suggestion === suggestion,
                    );

                    if (
                        commentResult?.codeReviewFeedbackData &&
                        commentResult?.deliveryStatus !== DeliveryStatus.FAILED
                    ) {
                        const commentId =
                            commentResult?.codeReviewFeedbackData?.commentId;
                        const pullRequestReviewId =
                            commentResult?.codeReviewFeedbackData
                                ?.pullRequestReviewId;

                        // Same split as in CommentManagerService: only a missing
                        // commentId breaks enrichment. `pullRequestReviewId`
                        // describes the review object that Bitbucket does not
                        // have, so demanding it reported an error on every
                        // healthy Bitbucket suggestion.
                        if (!commentId) {
                            this.logger.error({
                                message: `Suggestion enrichment has no comment id for PR#${pullRequest.number}`,
                                context: SuggestionService.name,
                                metadata: {
                                    prNumber: pullRequest.number,
                                    suggestionId: suggestion?.id,
                                    pullRequestReviewId,
                                    deliveryStatus:
                                        commentResult?.deliveryStatus,
                                    organizationAndTeamData,
                                },
                            });
                        }

                        return {
                            ...suggestion,
                            deliveryStatus: commentResult?.deliveryStatus,
                            implementationStatus:
                                ImplementationStatus.NOT_IMPLEMENTED,
                            comment: {
                                ...(suggestion?.comment || {}),
                                id: commentId,
                                pullRequestReviewId,
                            },
                        };
                    }

                    return {
                        ...suggestion,
                        deliveryStatus:
                            commentResult?.deliveryStatus ||
                            DeliveryStatus.FAILED,
                    };
                },
            ) as Partial<CodeSuggestion>[];

            return suggestionsWithStatus;
        } catch (error) {
            this.logger.log({
                message: `Error when trying to verify if suggestions were sent for PR#${pullRequest.number}`,
                error: error,
                context: SuggestionService.name,
                metadata: {
                    organizationAndTeamData,
                    pullRequest,
                    sortedPrioritizedSuggestions,
                    commentResults,
                },
            });
            return sortedPrioritizedSuggestions;
        }
    }

    /**
     * Extracts repriorized suggestions from comment results and removes them from discarded suggestions.
     * This prevents duplicate saves when a fallback suggestion replaces a failed prioritized suggestion.
     *
     * When a prioritized suggestion fails all retry attempts, it gets replaced by a fallback suggestion
     * from the discarded pool. The fallback suggestion is marked as REPRIORIZED and SENT.
     * This method extracts those repriorized suggestions and filters them out of the discarded array
     * to avoid saving them twice (once as sent, once as discarded).
     *
     * @public
     */
    public extractRepriorizedSuggestions(
        commentResults: CommentResult[],
        discardedSuggestions: Partial<CodeSuggestion>[],
    ): {
        repriorizedSuggestions: Partial<CodeSuggestion>[];
        filteredDiscardedSuggestions: Partial<CodeSuggestion>[];
    } {
        // Find all repriorized suggestions from comment results
        const repriorizedSuggestions: Partial<CodeSuggestion>[] = [];

        for (const result of commentResults) {
            const suggestion = result?.comment?.suggestion;
            if (
                suggestion?.priorityStatus === PriorityStatus.REPRIORIZED &&
                result?.deliveryStatus === DeliveryStatus.SENT
            ) {
                const repriorizedCommentId =
                    result?.codeReviewFeedbackData?.commentId;
                const repriorizedPullRequestReviewId =
                    result?.codeReviewFeedbackData?.pullRequestReviewId;

                if (
                    result?.codeReviewFeedbackData &&
                    (!repriorizedCommentId || !repriorizedPullRequestReviewId)
                ) {
                    this.logger.error({
                        message: `Repriorized suggestion enrichment missing comment IDs`,
                        context: SuggestionService.name,
                        metadata: {
                            suggestionId: suggestion?.id,
                            commentId: repriorizedCommentId,
                            pullRequestReviewId: repriorizedPullRequestReviewId,
                            deliveryStatus: result?.deliveryStatus,
                        },
                    });
                }

                repriorizedSuggestions.push({
                    ...suggestion,
                    deliveryStatus: DeliveryStatus.SENT,
                    implementationStatus: ImplementationStatus.NOT_IMPLEMENTED,
                    comment: result?.codeReviewFeedbackData
                        ? {
                              ...(suggestion?.comment || {}),
                              id: repriorizedCommentId,
                              pullRequestReviewId:
                                  repriorizedPullRequestReviewId,
                          }
                        : suggestion?.comment,
                });
            }
        }

        // Build a Set of repriorized suggestion IDs for efficient lookup
        const repriorizedIds = new Set(
            repriorizedSuggestions.map((s) => s.id).filter(Boolean),
        );

        // Filter out repriorized suggestions from discarded suggestions
        const filteredDiscardedSuggestions = discardedSuggestions.filter(
            (suggestion) => !repriorizedIds.has(suggestion.id),
        );

        return {
            repriorizedSuggestions,
            filteredDiscardedSuggestions,
        };
    }

    /**
     * Transforma commentResults de suggestions de PR level em ISuggestionByPR[]
     */
    public transformCommentResultsToPrLevelSuggestions(
        commentResults: any[],
    ): ISuggestionByPR[] {
        try {
            return commentResults
                .filter(
                    (result) =>
                        result?.comment?.type === 'pr_level' &&
                        result?.comment?.suggestion,
                )
                .map((result) => {
                    const suggestion = result.comment.suggestion;

                    return {
                        id: suggestion.id,
                        ...(suggestion.relevantFile && {
                            relevantFile: suggestion.relevantFile,
                        }),
                        ...(suggestion.repeatClaim && {
                            repeatClaim: suggestion.repeatClaim,
                        }),
                        ...(suggestion.repeatClaims?.length && {
                            repeatClaims: suggestion.repeatClaims,
                        }),
                        suggestionContent: suggestion.suggestionContent,
                        fullExplanation: suggestion.fullExplanation,
                        oneSentenceSummary: suggestion.oneSentenceSummary,
                        label: suggestion.label as LabelType,
                        severity: suggestion.severity as SeverityLevel,
                        brokenKodyRulesIds: suggestion.brokenKodyRulesIds || [],
                        // A single-comment custom agent posts at PR level;
                        // without it the agent's status line never counts them.
                        ...(suggestion.customAgent && {
                            customAgent: suggestion.customAgent,
                        }),
                        priorityStatus: PriorityStatus.PRIORITIZED, // Default para PR level
                        deliveryStatus: result.deliveryStatus as DeliveryStatus,
                        comment: result.codeReviewFeedbackData
                            ? (() => {
                                  const prLevelCommentId =
                                      result.codeReviewFeedbackData.commentId;
                                  const prLevelReviewId =
                                      result.codeReviewFeedbackData
                                          .pullRequestReviewId;

                                  // Third copy of the same over-strict guard; a
                                  // PR-level comment on Bitbucket has an id and
                                  // no review id, and that is not a failure.
                                  if (!prLevelCommentId) {
                                      this.logger.error({
                                          message: `PR-level suggestion has no comment id`,
                                          context: SuggestionService.name,
                                          metadata: {
                                              suggestionId: suggestion.id,
                                              pullRequestReviewId:
                                                  prLevelReviewId,
                                              deliveryStatus:
                                                  result.deliveryStatus,
                                          },
                                      });
                                  }

                                  return {
                                      id: prLevelCommentId,
                                      pullRequestReviewId: prLevelReviewId,
                                  };
                              })()
                            : undefined,
                        files: {
                            violatedFileSha:
                                suggestion.files?.violatedFileSha || [],
                            relatedFileSha:
                                suggestion.files?.relatedFileSha || [],
                        },
                        createdAt: new Date().toISOString(),
                        updatedAt: new Date().toISOString(),
                    };
                });
        } catch (error) {
            this.logger.error({
                message:
                    'Error transforming comment results to PR level suggestions',
                error,
                context: SuggestionService.name,
                metadata: { commentResultsCount: commentResults?.length },
            });
            return [];
        }
    }

    public async filterActiveReviewSuggestions<
        T extends { comment?: { id?: number | string } },
    >(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
        platformType: PlatformType;
        suggestions: T[];
    }): Promise<T[]> {
        const {
            organizationAndTeamData,
            repository,
            prNumber,
            platformType,
            suggestions,
        } = params;

        if (!suggestions?.length) {
            return suggestions;
        }

        const suggestionsWithCommentId = suggestions.filter(
            (suggestion) => suggestion?.comment?.id != null,
        );

        if (!suggestionsWithCommentId.length) {
            return suggestions;
        }

        try {
            // The provider round-trip (GraphQL review threads on GitHub, REST
            // review comments elsewhere) is the dominant cost of the review
            // screen's blocking suggestions fetch and its main rate-limit (429)
            // surface — it runs on every open, and the PR list warms it on
            // hover. Cache the raw provider result under a short TTL so repeat
            // opens and prefetches collapse onto one call. TTL is deliberately
            // short (unlike the files cache, which keys on the immutable head
            // SHA): review threads mutate when a comment is resolved or added
            // without any SHA change, so we trade a few seconds of staleness
            // for the burst absorption. A miss returns null; an empty result is
            // cached as [] so PRs with no comments don't re-hit the provider.
            const cacheKey = `pr-active-review-comments:${organizationAndTeamData.organizationId}:${repository.id}:${prNumber}:${platformType}`;
            let reviewComments =
                await this.cacheService.getFromCache<any[]>(cacheKey);

            if (reviewComments == null) {
                reviewComments =
                    platformType === PlatformType.GITHUB
                        ? await this.codeManagementService.getPullRequestReviewThreads(
                              {
                                  organizationAndTeamData,
                                  repository,
                                  prNumber,
                              },
                              platformType,
                          )
                        : await this.codeManagementService.getPullRequestReviewComments(
                              {
                                  organizationAndTeamData,
                                  repository,
                                  prNumber,
                              },
                              platformType,
                          );

                await this.cacheService.addToCache(
                    cacheKey,
                    reviewComments ?? [],
                    45_000,
                );
            }

            if (!reviewComments?.length) {
                return suggestions;
            }

            const activeCommentIds = new Set(
                reviewComments
                    .filter((comment) =>
                        this.isActiveReviewComment(comment, platformType),
                    )
                    .map((comment) => hostCommentKey(comment, platformType))
                    .filter(Boolean),
            );

            if (!activeCommentIds.size) {
                return [];
            }

            return suggestions.filter((suggestion) => {
                const suggestionCommentId = suggestion?.comment?.id;

                if (suggestionCommentId == null) {
                    return true;
                }

                return activeCommentIds.has(String(suggestionCommentId));
            });
        } catch (error) {
            this.logger.warn({
                message: `Failed to filter active review suggestions for PR#${prNumber}`,
                context: SuggestionService.name,
                metadata: {
                    organizationAndTeamData,
                    prNumber,
                    repositoryName: repository?.name,
                    platformType,
                    suggestionsCount: suggestions.length,
                },
                error,
            });

            return suggestions;
        }
    }

    /**
     * Resolves comments on the platform (GitHub, etc.) for implemented suggestions
     */
    public async resolveImplementedSuggestionsOnPlatform({
        organizationAndTeamData,
        repository,
        prNumber,
        platformType,
    }: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
        platformType: PlatformType;
    }) {
        try {
            const codeManagementRequestData = {
                organizationAndTeamData,
                repository: {
                    id: repository.id,
                    name: repository.name,
                },
                prNumber: prNumber,
            };

            const isPlatformTypeGithub: boolean =
                platformType === PlatformType.GITHUB;

            const pr =
                await this.pullRequestService.findByNumberAndRepositoryName(
                    prNumber,
                    repository.name,
                    organizationAndTeamData,
                );

            if (!pr) {
                this.logger.warn({
                    message: `PR #${prNumber} not found, skipping comment resolution.`,
                    context: SuggestionService.name,
                    metadata: {
                        organizationAndTeamData,
                        prNumber,
                        repositoryName: repository.name,
                    },
                });
                return;
            }

            const implementedSuggestionsCommentIds =
                this.getImplementedSuggestionsCommentIds(pr);

            if (implementedSuggestionsCommentIds.length === 0) {
                return;
            }

            let reviewComments: PullRequestReviewComment[] = [];

            /**
             * Marking comments as resolved in github needs to be done using another API.
             * Marking comments as resolved in github also is done using threadId rather than the comment Id.
             */
            if (isPlatformTypeGithub) {
                reviewComments =
                    await this.codeManagementService.getPullRequestReviewThreads(
                        codeManagementRequestData,
                    );
            } else if (platformType === PlatformType.GITLAB) {
                // GitLab's review-comments read drops Kody's own discussions
                // (hasKodyMarker), so an implemented Kody suggestion was
                // never found and its discussion stayed open (#2443). All
                // notes carry the root note id and discussion id this needs.
                const notes =
                    await this.codeManagementService.getAllCommentsInPullRequest(
                        codeManagementRequestData,
                    );
                if (!Array.isArray(notes)) {
                    this.logger.warn({
                        message: `Could not read the GitLab comments for PR#${prNumber}`,
                        context: SuggestionService.name,
                        metadata: {
                            organizationAndTeamData,
                            prNumber,
                            repositoryName: repository.name,
                        },
                    });
                    return;
                }
                reviewComments = notes.map((note: any) => ({
                    id: note.id,
                    threadId: note.threadId,
                    isResolved: note.resolved === true,
                    body: note.body ?? '',
                    author: note.author
                        ? {
                              id: note.author.id,
                              name: note.author.name,
                              username: note.author.username,
                          }
                        : undefined,
                    createdAt: note.created_at,
                    updatedAt: note.updated_at,
                }));
            } else {
                reviewComments =
                    await this.codeManagementService.getPullRequestReviewComments(
                        codeManagementRequestData,
                    );
            }

            if (reviewComments?.length === 0) {
                this.logger.warn({
                    message: `No review comments found for PR#${prNumber}`,
                    context: SuggestionService.name,
                    metadata: {
                        organizationAndTeamData,
                        prNumber,
                        repositoryName: repository.name,
                    },
                });
                return;
            }

            const implementedIds = new Set(implementedSuggestionsCommentIds);
            const foundComments = isPlatformTypeGithub
                ? reviewComments.filter((comment) =>
                      implementedIds.has(Number(comment.fullDatabaseId)),
                  )
                : platformType === PlatformType.AZURE_REPOS
                  ? reviewComments.filter((comment) =>
                        implementedIds.has(Number(comment.threadId)),
                    )
                  : reviewComments.filter((comment) =>
                        implementedIds.has(Number(comment.id)),
                    );

            const unresolvedComments = foundComments?.filter(
                (comment: PullRequestReviewComment) => !comment.isResolved,
            );

            if (unresolvedComments?.length > 0) {
                const promises = unresolvedComments.map(
                    async (foundComment: PullRequestReviewComment) => {
                        const commentId =
                            platformType === PlatformType.BITBUCKET
                                ? foundComment.id
                                : platformType === PlatformType.FORGEJO
                                  ? null
                                  : foundComment.threadId;

                        if (commentId == null) {
                            return null;
                        }

                        return this.codeManagementService.markReviewCommentAsResolved(
                            {
                                organizationAndTeamData,
                                repository,
                                prNumber: pr.number,
                                commentId: commentId,
                            },
                        );
                    },
                );

                // timeout mechanism for the Promise.allSettled operation to prevent potential hanging.
                await Promise.race([
                    Promise.allSettled(promises),
                    new Promise((_, reject) =>
                        setTimeout(
                            () => reject(new Error('Operation timed out')),
                            30000,
                        ),
                    ),
                ]);
            }
        } catch (error) {
            this.logger.error({
                message: `Error while resolving comments for PR#${prNumber}`,
                context: SuggestionService.name,
                error,
                metadata: {
                    organizationAndTeamData,
                    prNumber,
                    repositoryName: repository.name,
                },
            });
            return;
        }
    }

    private getImplementedSuggestionsCommentIds(
        pr: PullRequestsEntity,
    ): number[] {
        const implementedSuggestionsCommentIds: number[] = [];

        pr.files?.forEach((file) => {
            if (file.suggestions.length > 0) {
                file.suggestions
                    ?.filter(
                        (suggestion) =>
                            suggestion.comment &&
                            resolvesSuggestionThread(
                                suggestion.implementationStatus,
                            ) &&
                            suggestion.deliveryStatus === DeliveryStatus.SENT,
                    )
                    .forEach((filteredSuggestion) => {
                        implementedSuggestionsCommentIds.push(
                            filteredSuggestion.comment.id,
                        );
                    });
            }
        });

        return implementedSuggestionsCommentIds;
    }

    private isActiveReviewComment(
        comment: PullRequestReviewComment,
        platformType: PlatformType,
    ): boolean {
        if (platformType === PlatformType.GITHUB) {
            return !comment?.isResolved && !comment?.isOutdated;
        }

        return !comment?.isResolved;
    }
}
