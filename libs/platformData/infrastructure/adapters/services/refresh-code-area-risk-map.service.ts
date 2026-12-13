import { Inject, Injectable } from '@nestjs/common';
import { createLogger } from '@libs/core/log/logger';
import { createHash } from 'node:crypto';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';

import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { with429Retry } from '@libs/core/infrastructure/http/rate-limit-retry';
import { runWithBoundedTimeout } from '@libs/core/workflow/infrastructure/run-with-bounded-timeout';
import type { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import {
    buildCodeAreaRiskMap,
    rankCodeAreas,
    type CodeAreaRiskMap,
    type HistoricalAreaPullRequest,
} from '@libs/platformData/domain/code-area-risk/build-area-risk-map';
import {
    CODE_STRUCTURE_ANALYZER_VERSION,
    analyzeCodeStructure,
    supportsCodeStructureAnalysis,
} from '@libs/platformData/domain/code-area-risk/analyze-code-structure';
import {
    CodeAreaHistoryPrModel,
    CodeAreaHistorySyncModel,
} from '../repositories/schemas/code-area-history.model';
import {
    CODE_AREA_RISK_MAP_SERVICE_TOKEN,
    CodeAreaHistoryUnavailableError,
    type CodeAreaHistorySyncStatus,
    ICodeAreaRiskMapService,
} from '@libs/platformData/domain/code-area-risk/code-area-risk-map.contract';

const WINDOW_DAYS = 7;
const INITIAL_LOOKBACK_DAYS = 30;
const RETENTION_DAYS = 365;
const SYNC_VERSION = 3;
const MAX_PRS_PER_BATCH = 10;
const MAX_PRS_PER_WINDOW = 100;
const MAX_FILES_PER_PR = 100;
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const MAX_STRUCTURE_FILES = 60;
const MAX_FILES_PER_DIRECTORY = 3;
const STRUCTURE_FETCH_CONCURRENCY = 5;
const STRUCTURE_FETCH_TIMEOUT_MS = 15_000;
const DAY_MS = 24 * 60 * 60 * 1000;
// A repository whose PRs cannot be listed waits one scheduler run (2h), then
// twice as long after each further failure, up to a day. The slack keeps a
// run that starts a few seconds early from skipping it.
const LISTING_RETRY_BASE_MS = 2 * 60 * 60 * 1000;
const LISTING_RETRY_SLACK_MS = 10 * 60 * 1000;
const CLOSING_REFERENCE =
    /\b(?:fix(?:es|ed)?|clos(?:e|es|ed)|resolv(?:e|es|ed))\b\s*:?\s*(?:#(\d+)|(https?:\/\/[^\s)]+?\/issues\/(\d+)))\b/gi;
const BUG_LABEL = /\b(?:bug|defect|regression)\b/i;

interface SyncState {
    version: number;
    source: string;
    windowStart: string;
    windowEnd: string;
    cursorEnd: string;
    scanFloor: string;
    offset: number;
    windowPrNumbers: number[] | null;
    discoveredMergedPrs: number;
    sampled: boolean;
    complete: boolean;
}

@Injectable()
export class RefreshCodeAreaRiskMapService {
    private readonly logger = createLogger(RefreshCodeAreaRiskMapService.name);
    constructor(
        private readonly codeManagement: CodeManagementService,
        @Inject(CODE_AREA_RISK_MAP_SERVICE_TOKEN)
        private readonly maps: ICodeAreaRiskMapService,
        @InjectModel(CodeAreaHistoryPrModel.name)
        private readonly history: Model<CodeAreaHistoryPrModel>,
        @InjectModel(CodeAreaHistorySyncModel.name)
        private readonly sync: Model<CodeAreaHistorySyncModel>,
    ) {}

    async readStatus(
        organizationId: string,
        repositoryId: string,
    ): Promise<CodeAreaHistorySyncStatus | null> {
        if (
            typeof organizationId !== 'string' ||
            !organizationId ||
            typeof repositoryId !== 'string' ||
            !repositoryId
        ) {
            throw new Error('Invalid code-area map key');
        }
        const state = await this.sync
            .findOne(
                {
                    organizationId: { $eq: organizationId },
                    repositoryId: { $eq: repositoryId },
                },
                {
                    source: 1,
                    windowStart: 1,
                    windowEnd: 1,
                    cursorEnd: 1,
                    discoveredMergedPrs: 1,
                    complete: 1,
                    retryAfter: 1,
                },
            )
            .lean()
            .exec();
        if (!state) return null;
        return {
            source: state.source,
            windowStart: state.windowStart,
            windowEnd: state.windowEnd,
            cursorEnd: state.cursorEnd,
            discoveredMergedPrs: state.discoveredMergedPrs,
            complete: state.complete,
            retryAfter: state.retryAfter ?? null,
        };
    }

    /** One bounded, idempotent batch. A scheduler can call it until complete. */
    async refreshOneBatch(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
    }): Promise<{
        complete: boolean;
        processed: number;
        failed: boolean;
        cursorEnd: string;
    }> {
        const { organizationAndTeamData, repository } = params;
        const organizationId = organizationAndTeamData.organizationId;
        if (
            typeof organizationId !== 'string' ||
            !organizationId ||
            typeof repository.id !== 'string' ||
            !repository.id ||
            typeof repository.name !== 'string' ||
            !repository.name
        ) {
            throw new Error(
                'Organization and repository are required for area history',
            );
        }
        const key = { organizationId, repositoryId: repository.id };
        let pruneBefore: string | null = null;
        // The listing backoff is changed only by the targeted updates below.
        // Leaving it out of the cursor state keeps the whole-state writes of
        // this batch from writing back a value another refresh has changed.
        const stored = await this.sync
            .findOne(key, { listingFailures: 0, retryAfter: 0 })
            .lean()
            .exec();
        let state = stored as (SyncState & typeof key) | null;
        if (!state || state.version !== SYNC_VERSION) {
            const now = new Date();
            const windowStart = new Date(
                now.getTime() - INITIAL_LOOKBACK_DAYS * DAY_MS,
            ).toISOString();
            if (state) {
                // Older previews began a year-long backfill. Reset that cursor
                // and its records so the bounded bootstrap is actually applied.
                await this.history.deleteMany(key);
            }
            state = {
                ...key,
                version: SYNC_VERSION,
                source:
                    (await this.codeManagement.getTypeIntegration(
                        organizationAndTeamData,
                    )) ?? 'unknown',
                windowStart,
                windowEnd: now.toISOString(),
                cursorEnd: now.toISOString(),
                scanFloor: windowStart,
                offset: 0,
                windowPrNumbers: null,
                discoveredMergedPrs: 0,
                sampled: false,
                complete: false,
            };
            await this.sync.updateOne(key, { $set: state }, { upsert: true });
        }
        if (
            ![PlatformType.GITHUB, PlatformType.GITLAB].includes(
                state.source as PlatformType,
            )
        ) {
            throw new Error(
                `Area history does not support ${state.source} date-filtered scans yet`,
            );
        }
        if (state.complete) {
            const now = new Date();
            if (now.getTime() - Date.parse(state.windowEnd) < DAY_MS) {
                const existing = await this.maps.read(
                    organizationId,
                    repository.id,
                );
                if (
                    existing &&
                    this.isStructureStale(existing.structureCoverage)
                ) {
                    await this.addCodeStructureSample(
                        existing,
                        organizationAndTeamData,
                        repository,
                    );
                    this.boundSnapshot(existing);
                    await this.maps.save(
                        organizationId,
                        repository.id,
                        existing,
                    );
                }
                return {
                    complete: true,
                    processed: 0,
                    failed: false,
                    cursorEnd: state.cursorEnd,
                };
            }
            const nextWindowStart = new Date(
                Math.max(
                    Date.parse(state.windowStart),
                    now.getTime() - RETENTION_DAYS * DAY_MS,
                ),
            ).toISOString();
            if (nextWindowStart !== state.windowStart) {
                pruneBefore = nextWindowStart;
            }
            state = {
                ...state,
                windowStart: nextWindowStart,
                scanFloor: state.windowEnd,
                windowEnd: now.toISOString(),
                cursorEnd: now.toISOString(),
                offset: 0,
                windowPrNumbers: null,
                complete: false,
            };
            await this.sync.updateOne(key, { $set: state });
        }

        const rangeEnd = Date.parse(state.cursorEnd);
        const rangeStart = Math.max(
            Date.parse(state.scanFloor ?? state.windowStart),
            rangeEnd - WINDOW_DAYS * DAY_MS,
        );
        let orderedNumbers = state.windowPrNumbers;
        if (!orderedNumbers) {
            const listed = await with429Retry(
                () =>
                    this.codeManagement.getPullRequestsByRepository({
                        organizationAndTeamData,
                        repository,
                        filters: {
                            startDate: new Date(rangeStart).toISOString(),
                            endDate: new Date(rangeEnd).toISOString(),
                            dateField: 'updated',
                            maxResults: MAX_PRS_PER_WINDOW,
                        },
                    }),
                { maxAttempts: 4, baseDelayMs: 2_000, maxDelayMs: 30_000 },
            );
            if (!Array.isArray(listed)) {
                // An uninstalled App or a deleted repository answers the same
                // on every run: back off instead of asking again each time.
                const counted = await this.sync
                    .findOneAndUpdate(
                        key,
                        { $inc: { listingFailures: 1 } },
                        {
                            returnDocument: 'after',
                            projection: { listingFailures: 1 },
                        },
                    )
                    .lean()
                    .exec();
                const attempt = Math.max(1, counted?.listingFailures ?? 1);
                const retryAfter = new Date(
                    Date.now() +
                        Math.min(
                            LISTING_RETRY_BASE_MS * 2 ** (attempt - 1),
                            DAY_MS,
                        ) -
                        LISTING_RETRY_SLACK_MS,
                ).toISOString();
                // Only while the count is still ours: a listing that succeeded
                // in between cleared it, and its deadline must not come back.
                await this.sync.updateOne(
                    { ...key, listingFailures: attempt },
                    { $set: { retryAfter } },
                );
                throw new CodeAreaHistoryUnavailableError(attempt, retryAfter);
            }
            // Cleared from what is stored, not from this run's earlier read,
            // so a failure recorded meanwhile cannot outlive the recovery.
            const recovered = await this.sync
                .findOneAndUpdate(
                    {
                        ...key,
                        $or: [
                            { listingFailures: { $gt: 0 } },
                            { retryAfter: { $ne: null } },
                        ],
                    },
                    { $set: { listingFailures: 0, retryAfter: null } },
                    { projection: { listingFailures: 1 } },
                )
                .lean()
                .exec();
            if (recovered) {
                this.logger.log({
                    message: 'Code-area history listing recovered',
                    context: RefreshCodeAreaRiskMapService.name,
                    metadata: {
                        organizationId,
                        repositoryId: repository.id,
                        failedRuns: recovered.listingFailures,
                    },
                });
            }
            orderedNumbers = listed
                .filter((pr) => Number.isInteger(pr.number ?? pr.pull_number))
                .sort(
                    (a, b) =>
                        String(
                            b.updated_at ?? b.created_at ?? '',
                        ).localeCompare(
                            String(a.updated_at ?? a.created_at ?? ''),
                        ) ||
                        (b.number ?? b.pull_number) -
                            (a.number ?? a.pull_number),
                )
                .map((pr) => pr.number ?? pr.pull_number);
        }
        const batch = orderedNumbers.slice(
            state.offset,
            state.offset + MAX_PRS_PER_BATCH,
        );
        const issuesSupported = await this.codeManagement
            .isIssuesSupported(organizationAndTeamData)
            .catch(() => false);
        let processed = 0;
        let failed = false;
        let truncatedFiles = false;
        for (const number of batch) {
            try {
                const pr = await with429Retry(
                    () =>
                        this.codeManagement.getPullRequest({
                            organizationAndTeamData,
                            repository,
                            prNumber: number,
                        }),
                    {
                        maxAttempts: 4,
                        baseDelayMs: 2_000,
                        maxDelayMs: 30_000,
                    },
                );
                if (!pr) {
                    failed = true;
                    continue;
                }
                const mergedAt = pr?.merged_at ? Date.parse(pr.merged_at) : NaN;
                if (!Number.isFinite(mergedAt)) continue;
                const files = await with429Retry(
                    () =>
                        this.codeManagement.getFilesByPullRequestId({
                            organizationAndTeamData,
                            repository,
                            prNumber: number,
                            headSha: pr.head?.sha,
                            baseSha: pr.base?.sha,
                        }),
                    { maxAttempts: 4, baseDelayMs: 2_000, maxDelayMs: 30_000 },
                );
                const linkedBugIssues = issuesSupported
                    ? await this.findLinkedBugIssues(
                          organizationAndTeamData,
                          repository,
                          String(pr.body ?? ''),
                          String(pr.prURL ?? ''),
                      )
                    : null;
                const evidence: HistoricalAreaPullRequest = {
                    number,
                    url: pr.prURL ?? '',
                    title: pr.title ?? '',
                    mergedAt: new Date(mergedAt).toISOString(),
                    linkedBugIssues,
                    files: Array.isArray(files)
                        ? files
                              .map((file) => file.filename ?? file.path)
                              .filter((path): path is string => !!path)
                              .slice(0, MAX_FILES_PER_PR)
                        : [],
                    filesComplete:
                        Array.isArray(files) &&
                        files.length <= MAX_FILES_PER_PR,
                };
                if (Array.isArray(files) && files.length > MAX_FILES_PER_PR) {
                    truncatedFiles = true;
                }
                await this.history.updateOne(
                    { ...key, number },
                    { $set: evidence },
                    { upsert: true },
                );
                processed += 1;
            } catch (error) {
                failed = true;
                this.logger.warn({
                    message: 'Skipping unreadable PR in code-area history',
                    context: RefreshCodeAreaRiskMapService.name,
                    metadata: {
                        organizationId,
                        repositoryId: repository.id,
                        number,
                    },
                    error,
                });
            }
        }

        const finishedRange =
            state.offset + batch.length >= orderedNumbers.length;
        const nextState: SyncState = {
            ...state,
            offset: finishedRange ? 0 : state.offset + batch.length,
            windowPrNumbers: finishedRange ? null : orderedNumbers,
            cursorEnd: finishedRange
                ? new Date(rangeStart).toISOString()
                : state.cursorEnd,
            discoveredMergedPrs: state.discoveredMergedPrs + processed,
            sampled:
                state.sampled ||
                failed ||
                truncatedFiles ||
                orderedNumbers.length >= MAX_PRS_PER_WINDOW,
            complete:
                finishedRange &&
                rangeStart <= Date.parse(state.scanFloor ?? state.windowStart),
        };
        if (pruneBefore) {
            await this.history.deleteMany({
                ...key,
                mergedAt: { $lt: pruneBefore },
            });
        }
        const records = await this.history.find(key).lean().exec();
        const snapshot = buildCodeAreaRiskMap({
            source: state.source,
            windowStart: state.windowStart,
            windowEnd: state.windowEnd,
            refreshedAt: new Date().toISOString(),
            discoveredMergedPrs: nextState.discoveredMergedPrs,
            scanComplete: nextState.complete,
            sampled: nextState.sampled,
            pullRequests: records,
        });
        const previous = await this.maps.read(organizationId, repository.id);
        if (
            nextState.complete ||
            this.isStructureStale(previous?.structureCoverage) ||
            ((previous?.structureCoverage?.eligibleFiles ?? 0) > 0 &&
                (previous?.structureCoverage?.analyzedFiles ?? 0) === 0)
        ) {
            await this.addCodeStructureSample(
                snapshot,
                organizationAndTeamData,
                repository,
            );
        } else {
            const previousByPath = new Map(
                previous.directDirectories.map((area) => [
                    area.path,
                    area.structure,
                ]),
            );
            snapshot.directDirectories = snapshot.directDirectories.map(
                (area) => ({
                    ...area,
                    ...(previousByPath.get(area.path)
                        ? { structure: previousByPath.get(area.path) }
                        : {}),
                }),
            );
            const eligibleFiles = snapshot.files.filter((file) =>
                supportsCodeStructureAnalysis(file.path),
            ).length;
            const analyzedFiles = snapshot.directDirectories.reduce(
                (sum, area) => sum + (area.structure?.analyzedFiles ?? 0),
                0,
            );
            snapshot.structureCoverage = {
                eligibleFiles,
                analyzedFiles,
                sampled: analyzedFiles < eligibleFiles,
                analyzerVersion: CODE_STRUCTURE_ANALYZER_VERSION,
            };
            snapshot.version = createHash('sha256')
                .update(JSON.stringify(snapshot))
                .digest('hex');
        }
        this.boundSnapshot(snapshot);
        await this.maps.save(organizationId, repository.id, snapshot);
        await this.sync.updateOne(key, { $set: nextState });
        return {
            complete: nextState.complete,
            processed,
            failed,
            cursorEnd: nextState.cursorEnd,
        };
    }

    private isStructureStale(
        coverage: CodeAreaRiskMap['structureCoverage'],
    ): boolean {
        return (
            !coverage ||
            coverage.analyzerVersion !== CODE_STRUCTURE_ANALYZER_VERSION
        );
    }

    private boundSnapshot(snapshot: CodeAreaRiskMap): void {
        if (Buffer.byteLength(JSON.stringify(snapshot)) <= MAX_SNAPSHOT_BYTES) {
            return;
        }
        snapshot.coverage.sampled = true;
        snapshot.files = rankCodeAreas(snapshot.files).slice(0, 1000);
        snapshot.directDirectories = rankCodeAreas(
            snapshot.directDirectories,
        ).slice(0, 500);
        snapshot.directories = rankCodeAreas(snapshot.directories).slice(
            0,
            500,
        );
        while (
            Buffer.byteLength(JSON.stringify(snapshot)) > MAX_SNAPSHOT_BYTES
        ) {
            snapshot.files = snapshot.files.slice(
                0,
                Math.floor(snapshot.files.length / 2),
            );
            snapshot.directories = snapshot.directories.slice(
                0,
                Math.floor(snapshot.directories.length / 2),
            );
            snapshot.directDirectories = snapshot.directDirectories.slice(
                0,
                Math.floor(snapshot.directDirectories.length / 2),
            );
        }
        snapshot.version = createHash('sha256')
            .update(JSON.stringify({ ...snapshot, version: '' }))
            .digest('hex');
    }

    private async addCodeStructureSample(
        snapshot: CodeAreaRiskMap,
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { id: string; name: string },
    ): Promise<void> {
        const eligible = snapshot.files.filter((area) =>
            supportsCodeStructureAnalysis(area.path),
        );
        const filesByDirectory = new Map<string, typeof eligible>();
        for (const file of eligible) {
            const slash = file.path.lastIndexOf('/');
            const parent = slash < 0 ? '.' : file.path.slice(0, slash);
            const files = filesByDirectory.get(parent) ?? [];
            files.push(file);
            filesByDirectory.set(parent, files);
        }
        const selected = new Set<string>();
        for (const area of [...snapshot.directDirectories].sort(
            (a, b) => b.changedPrs - a.changedPrs,
        )) {
            const candidates = [
                ...(filesByDirectory.get(area.path) ?? []),
            ].sort((a, b) => b.changedPrs - a.changedPrs);
            for (const file of candidates.slice(0, MAX_FILES_PER_DIRECTORY)) {
                if (selected.size >= MAX_STRUCTURE_FILES) break;
                selected.add(file.path);
            }
            if (selected.size >= MAX_STRUCTURE_FILES) break;
        }
        const results = new Map<
            string,
            { functions: number; functionsNeedingAttention: number }
        >();
        if (selected.size) {
            const branch = await this.codeManagement
                .getDefaultBranch({ organizationAndTeamData, repository })
                .catch((error) => {
                    this.logger.warn({
                        message:
                            'Could not load default branch for structure sampling',
                        context: RefreshCodeAreaRiskMapService.name,
                        error,
                        metadata: {
                            organizationId:
                                organizationAndTeamData.organizationId,
                            teamId: organizationAndTeamData.teamId,
                            repositoryId: repository.id,
                        },
                    });
                    return null;
                });
            if (typeof branch === 'string' && branch) {
                const paths = [...selected];
                for (
                    let offset = 0;
                    offset < paths.length;
                    offset += STRUCTURE_FETCH_CONCURRENCY
                ) {
                    await Promise.all(
                        paths
                            .slice(offset, offset + STRUCTURE_FETCH_CONCURRENCY)
                            .map(async (path) => {
                                const response = await runWithBoundedTimeout(
                                    this.codeManagement.getRepositoryContentFile(
                                        {
                                            organizationAndTeamData,
                                            repository,
                                            file: { filename: path },
                                            pullRequest: {
                                                head: { ref: branch },
                                                base: { ref: branch },
                                            },
                                            suppressNotFoundLogs: true,
                                        },
                                    ),
                                    STRUCTURE_FETCH_TIMEOUT_MS,
                                    'structure file fetch',
                                ).catch((error) => {
                                    const failure = error as {
                                        status?: number;
                                        response?: { status?: number };
                                    };
                                    if (
                                        (failure?.status ??
                                            failure?.response?.status) !== 404
                                    ) {
                                        this.logger.warn({
                                            message:
                                                'Could not load file for structure sampling',
                                            context:
                                                RefreshCodeAreaRiskMapService.name,
                                            error,
                                            metadata: {
                                                organizationId:
                                                    organizationAndTeamData.organizationId,
                                                teamId: organizationAndTeamData.teamId,
                                                repositoryId: repository.id,
                                                branch,
                                                path,
                                                timeoutMs:
                                                    STRUCTURE_FETCH_TIMEOUT_MS,
                                            },
                                        });
                                    }
                                    return null;
                                });
                                const encoded = response?.data?.content;
                                const encoding = response?.data?.encoding;
                                if (typeof encoded !== 'string') return;
                                const content =
                                    encoding === 'base64'
                                        ? Buffer.from(
                                              encoded,
                                              'base64',
                                          ).toString('utf8')
                                        : encoding === 'utf-8'
                                          ? encoded
                                          : null;
                                if (content === null) return;
                                try {
                                    const result = await analyzeCodeStructure(
                                        path,
                                        content,
                                    );
                                    if (result) results.set(path, result);
                                } catch (error) {
                                    // Optional analysis must not discard history
                                    // or prevent its resumable cursor being saved.
                                    this.logger.warn({
                                        message:
                                            'Could not analyze file for structure sampling',
                                        context:
                                            RefreshCodeAreaRiskMapService.name,
                                        error,
                                        metadata: {
                                            organizationId:
                                                organizationAndTeamData.organizationId,
                                            repositoryId: repository.id,
                                            path,
                                        },
                                    });
                                }
                            }),
                    );
                }
            }
        }
        snapshot.directDirectories = snapshot.directDirectories.map((area) => {
            const files = filesByDirectory.get(area.path) ?? [];
            const measured = files
                .map((file) => results.get(file.path))
                .filter((result) => result !== undefined);
            return {
                ...area,
                structure: {
                    eligibleFiles: files.length,
                    analyzedFiles: measured.length,
                    functions: measured.reduce(
                        (sum, result) => sum + result.functions,
                        0,
                    ),
                    functionsNeedingAttention: measured.reduce(
                        (sum, result) => sum + result.functionsNeedingAttention,
                        0,
                    ),
                    files: files
                        .filter((file) => results.has(file.path))
                        .map((file) => ({
                            path: file.path,
                            ...results.get(file.path)!,
                        }))
                        .sort(
                            (a, b) =>
                                b.functionsNeedingAttention -
                                    a.functionsNeedingAttention ||
                                a.path.localeCompare(b.path),
                        ),
                },
            };
        });
        snapshot.structureCoverage = {
            eligibleFiles: eligible.length,
            analyzedFiles: results.size,
            sampled: results.size < eligible.length,
            analyzerVersion: CODE_STRUCTURE_ANALYZER_VERSION,
        };
        snapshot.version = createHash('sha256')
            .update(JSON.stringify(snapshot))
            .digest('hex');
    }

    private async findLinkedBugIssues(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { id: string; name: string },
        body: string,
        prUrl: string,
    ): Promise<string[] | null> {
        let pathParts = repository.name.split('/').filter(Boolean);
        try {
            const urlParts = new URL(prUrl).pathname.split('/').filter(Boolean);
            const boundary = urlParts.findIndex((part) =>
                ['-', 'pull', 'pulls', 'merge_requests'].includes(part),
            );
            if (boundary > 1) pathParts = urlParts.slice(0, boundary);
        } catch {
            // The stored repository path remains the fallback.
        }
        const name = pathParts.at(-1);
        const owner = pathParts.slice(0, -1).join('/');
        if (!owner || !name) return null;
        const numbers = [
            ...new Set(
                [...body.matchAll(CLOSING_REFERENCE)]
                    .filter((match) => {
                        if (!match[2]) return true;
                        try {
                            const issueUrl = new URL(match[2]);
                            const pr = new URL(prUrl);
                            const issueParts = issueUrl.pathname
                                .split('/')
                                .filter(Boolean);
                            const issueRepositoryParts = issueParts.slice(
                                0,
                                issueParts.at(-3) === '-' ? -3 : -2,
                            );
                            return (
                                issueUrl.origin === pr.origin &&
                                issueRepositoryParts.join('/') ===
                                    pathParts.join('/')
                            );
                        } catch {
                            return false;
                        }
                    })
                    .map((match) => Number(match[1] ?? match[3]))
                    .filter(
                        (number) => Number.isSafeInteger(number) && number > 0,
                    ),
            ),
        ].slice(0, 5);
        const urls: string[] = [];
        for (const issueNumber of numbers) {
            try {
                const issue = await with429Retry(
                    () =>
                        this.codeManagement.getIssue({
                            organizationAndTeamData,
                            repository: { id: repository.id, owner, name },
                            issueNumber,
                        }),
                    { maxAttempts: 4, baseDelayMs: 2_000, maxDelayMs: 30_000 },
                );
                if (issue?.labels.some((label) => BUG_LABEL.test(label))) {
                    urls.push(issue.url);
                }
            } catch {
                return null;
            }
        }
        return urls;
    }
}
