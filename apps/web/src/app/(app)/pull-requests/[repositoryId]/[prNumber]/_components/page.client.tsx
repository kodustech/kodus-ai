"use client";

import { useEffect, useMemo, useState } from "react";
import NextLink from "next/link";
import { useSearchParams } from "next/navigation";
import { Skeleton } from "@components/ui/skeleton";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import {
    useInfinitePullRequestExecutions,
    usePullRequestFiles,
    usePullRequestSuggestions,
    type PullRequestCommit,
    type PullRequestExecution,
    type PullRequestFile,
} from "@services/pull-requests";
import { mainRunOf } from "@services/runtime/model/pull-request-runs";
import { prefetchRuntimeRun } from "@services/runtime/queries";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeftIcon } from "lucide-react";
import { parseAsStringLiteral, useQueryState } from "nuqs";
// Review screen — ported from the `try` app: a max-w page that scrolls as a
// whole, with sticky left (file tree) and right (issues/metadata) rails and a
// center column carrying the PR header + diff.
import { ErrorBoundary, type FallbackProps } from "react-error-boundary";
import { useFeatureFlags } from "src/app/(app)/settings/_components/context";
import { isReleasedTo } from "src/core/config/feature-flags";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";

import { BusinessLogicCard } from "./business-logic-card";
import { DecisionCard } from "./decision-card";
import { DiffViewer } from "./diff-viewer";
import {
    effectiveReviewStatus,
    emptyFindingsLabel,
    MAX_RUN_PAGES,
    shouldLoadMoreRuns,
    type ReviewRunStatus,
} from "./review-run-status";
import { ReviewStateProvider, useReviewStore } from "./review-store";
import { LatestRunNotice, PrRunsTab } from "./runs-tab";
import { usePrRuntime } from "./runtime-card";
import { PrRuntimeTab } from "./runtime-tab";
import { adaptForTryDiffViewer, buildHeaderPrInfo } from "./try-port/adapt";
import { CommitsList } from "./try-port/CommitsList";
import { FileTree, type FileTreeMode } from "./try-port/FileTree";
import { PrHeader, type PrTab } from "./try-port/PrHeader";
import { RightSidebar } from "./try-port/RightSidebar";
import type { ReviewIssue } from "./try-port/types";

// Web only carries data for these tabs (Kody doesn't store the PR body or
// comment threads), so we render a narrower tab bar than try's four.
const WEB_TABS: PrTab[] = ["review", "commits", "runs"];
const FILE_TREE_MODE_KEY = "kodus:pr-file-tree-mode";

function PanelError({ error }: FallbackProps) {
    const message =
        error instanceof Error ? error.message : String(error ?? "");
    return (
        <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--bg-2)]/70 p-6 text-center text-sm">
            <p className="font-semibold text-[var(--red)]">
                This panel crashed
            </p>
            <p className="max-w-md font-mono text-xs break-words text-[var(--text-dim)]">
                {message}
            </p>
        </div>
    );
}

/**
 * Slim bar above the diff: signal hierarchy on the left (what needs attention
 * vs. what's minor) and review progress on the right (files viewed / total).
 * Gives the reviewer an overview and a sense of "where am I" before the diff —
 * the two things GitHub's raw file list never answers.
 */
function ReviewProgressBar({
    viewed,
    total,
    bugs,
    flags,
    reviewStatus,
}: {
    viewed: number;
    total: number;
    bugs: number;
    flags: number;
    reviewStatus?: ReviewRunStatus;
}) {
    const pct = total > 0 ? Math.round((100 * viewed) / total) : 0;
    // Mirror the rail buckets exactly so the two summaries always agree:
    // "N potential bugs · M flags · X/Y viewed".
    const clean = bugs + flags === 0;
    const empty = emptyFindingsLabel(reviewStatus);
    const emptyColor = {
        clean: "var(--green)",
        danger: "var(--color-danger)",
        warning: "var(--color-warning)",
        muted: "var(--text-dim)",
    }[empty.tone];
    return (
        <div className="mt-2 mb-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--border)] bg-[var(--bg-2)]/70 px-4 py-2.5">
            <div className="flex items-center gap-2.5 text-sm">
                {clean ? (
                    <span
                        className="inline-flex items-center gap-1.5 font-medium"
                        style={{ color: emptyColor }}>
                        <span
                            className="size-1.5 rounded-full"
                            style={{ backgroundColor: emptyColor }}
                        />
                        {empty.text}
                    </span>
                ) : (
                    <>
                        {bugs > 0 && (
                            <span
                                className="inline-flex items-center gap-1.5 font-medium"
                                style={{ color: "var(--color-danger)" }}>
                                <span
                                    className="size-1.5 rounded-full"
                                    style={{
                                        backgroundColor: "var(--color-danger)",
                                    }}
                                />
                                {bugs} potential bug{bugs === 1 ? "" : "s"}
                            </span>
                        )}
                        {flags > 0 && (
                            <span className="text-[var(--text-dim)]">
                                {bugs > 0 ? "· " : ""}
                                {flags} flag{flags === 1 ? "" : "s"}
                            </span>
                        )}
                    </>
                )}
            </div>
            <div className="flex items-center gap-2.5">
                <span className="font-mono text-xs text-[var(--text-muted)] tabular-nums">
                    {viewed} / {total} viewed
                </span>
                <span
                    className="h-1.5 w-24 overflow-hidden rounded-full bg-[var(--bg-4)]"
                    role="progressbar"
                    aria-valuenow={pct}
                    aria-valuemin={0}
                    aria-valuemax={100}>
                    <span
                        className="block h-full rounded-full bg-[var(--accent)] transition-[width] duration-300"
                        style={{ width: `${pct}%` }}
                    />
                </span>
            </div>
        </div>
    );
}

// Newest first, the same order the PR list uses for a PR's runs.
const runTime = (run: PullRequestExecution) =>
    Date.parse(
        run.automationExecution?.createdAt ||
            run.automationExecution?.updatedAt ||
            run.updatedAt ||
            run.createdAt ||
            "",
    ) || 0;

interface ReviewPageClientProps {
    repositoryId: string;
    prNumber: number;
}

export function ReviewPageClient({
    repositoryId,
    prNumber,
}: ReviewPageClientProps) {
    const { teamId } = useSelectedTeamId();

    const {
        data: suggestionsData,
        isLoading: suggestionsLoading,
        error: suggestionsError,
    } = usePullRequestSuggestions(repositoryId, prNumber);

    // Get PR metadata from executions
    const {
        items: executions,
        data: runPages,
        hasNextPage,
        fetchNextPage,
        refetch: refetchRuns,
        isFetching,
        isFetchingNextPage,
        isFetchNextPageError,
        isError: lastFetchFailed,
    } = useInfinitePullRequestExecutions(
        {
            teamId,
            repositoryId,
            pullRequestNumber: prNumber.toString(),
        },
        // Every run of the PR, not just the latest: the empty state needs to
        // know whether any of them finished clean (see effectiveReviewStatus).
        { pageSize: 20 },
    );

    const prRuns = useMemo(
        () =>
            executions
                .filter((e) => e.prNumber === prNumber)
                .sort((a, b) => runTime(b) - runTime(a)),
        [executions, prNumber],
    );
    const prExecution = prRuns[0];
    const reviewStatus = effectiveReviewStatus(
        prRuns.map((run) => run.automationExecution?.status),
        hasNextPage,
    );

    // A clean run can sit past the first page on a PR with many pushes; page
    // on just until one shows up (see shouldLoadMoreRuns).
    const hasCleanRun = prRuns.some(
        (run) => run.automationExecution?.status === "success",
    );
    const pagesLoaded = runPages?.pages.length ?? 0;
    useEffect(() => {
        if (
            shouldLoadMoreRuns({
                hasNextPage,
                hasCleanRun,
                isFetching,
                lastFetchFailed,
                pagesLoaded,
            })
        ) {
            fetchNextPage();
        }
    }, [
        hasNextPage,
        hasCleanRun,
        isFetching,
        lastFetchFailed,
        pagesLoaded,
        fetchNextPage,
    ]);

    // Extract repo name from suggestions or execution data
    const repoFullName =
        suggestionsData?.data?.repositoryFullName ??
        prExecution?.repositoryName;
    const repoName = repoFullName?.includes("/")
        ? repoFullName.split("/").pop()
        : repoFullName;

    // A nameless request makes the API enumerate repositories. Only use
    // that fallback once both sources settle or the metadata budget expires.
    const pendingName =
        !repoName && (suggestionsLoading || (!runPages && !lastFetchFailed));
    const identity = JSON.stringify([teamId, repositoryId, prNumber]);
    const [expiredIdentity, setExpiredIdentity] = useState<string>();
    useEffect(() => {
        if (!pendingName || !teamId) return;
        const timer = setTimeout(() => setExpiredIdentity(identity), 3000);
        return () => clearTimeout(timer);
    }, [pendingName, identity, teamId]);
    const waitingForName = pendingName && expiredIdentity !== identity;

    const {
        data: filesData,
        isLoading: filesLoading,
        error: filesError,
    } = usePullRequestFiles(
        repositoryId,
        prNumber,
        teamId,
        repoName,
        !waitingForName,
    );

    // Derive these through useMemo so their reference is stable across renders
    // while the underlying query data is unchanged. Without it, `?? []` (and
    // the optional-chain miss during loading) hands a fresh array to every
    // downstream memo — adaptForTryDiffViewer, buildTree, buildCohorts — on
    // each render, defeating their memoization on a screen whose diffs are the
    // expensive part to recompute.
    const fileSuggestions = useMemo(
        () => suggestionsData?.data?.suggestions?.files ?? [],
        [suggestionsData],
    );
    const prLevelSuggestions = useMemo(
        () => suggestionsData?.data?.suggestions?.prLevel ?? [],
        [suggestionsData],
    );
    const patchFiles: PullRequestFile[] = useMemo(
        () => filesData?.data?.files ?? [],
        [filesData],
    );
    const commits: PullRequestCommit[] = useMemo(
        () => filesData?.data?.commits ?? [],
        [filesData],
    );
    const patchFilenames = useMemo(
        () => patchFiles.map((f) => f.filename),
        [patchFiles],
    );

    if (suggestionsLoading) {
        return <ReviewPageSkeleton />;
    }

    if (suggestionsError) {
        return (
            <div className="flex h-full items-center justify-center">
                <div className="text-center">
                    <p className="text-sm text-red-500">
                        Failed to load review data.
                    </p>
                    <p className="text-text-tertiary mt-1 text-xs">
                        {suggestionsError.message}
                    </p>
                </div>
            </div>
        );
    }

    return (
        <ReviewStateProvider
            suggestions={fileSuggestions}
            patchFilenames={patchFilenames}>
            <ReviewLayout
                execution={prExecution}
                runs={prRuns}
                runsLoading={!runPages && !lastFetchFailed}
                runsHasMore={hasNextPage}
                // Every loaded page is polled, so the tab loads no more pages
                // than the page does on its own (see shouldLoadMoreRuns).
                runsCanLoadMore={pagesLoaded < MAX_RUN_PAGES}
                runsLoadingMore={
                    isFetchingNextPage || (!runPages && isFetching)
                }
                // A failed poll keeps the runs on screen; only a failed first
                // load or older page is the tab's to report.
                runsLoadFailed={
                    runPages ? isFetchNextPageError : lastFetchFailed
                }
                onLoadMoreRuns={() =>
                    runPages ? fetchNextPage() : refetchRuns()
                }
                reviewStatus={reviewStatus}
                fileSuggestions={fileSuggestions}
                prLevelSuggestions={prLevelSuggestions}
                patchFiles={patchFiles}
                commits={commits}
                commitsUnavailable={
                    !!filesData?.data?.commitsUnavailable || !!filesError
                }
                patchesLoading={waitingForName || filesLoading}
                patchesError={filesError}
                prNumber={prNumber}
                repositoryId={repositoryId}
                prUrl={prExecution?.url}
                repositoryName={
                    suggestionsData?.data?.repositoryFullName ??
                    prExecution?.repositoryName
                }
            />
        </ReviewStateProvider>
    );
}

// Mirrors ReviewLayout's shell (max-w-[1600px] + file-tree / diff / sidebar
// grid) so the page paints its structure immediately instead of a centered
// spinner while suggestions load.
export function ReviewPageSkeleton() {
    return (
        <div className="kodus-scroll h-full overflow-y-auto bg-[var(--bg)]">
            <section className="px-6 py-6">
                <div className="mx-auto max-w-[1600px]">
                    <Skeleton className="mb-4 h-4 w-28" />
                    <div className="grid grid-cols-1 gap-5 lg:grid-cols-[280px_minmax(0,1fr)_300px]">
                        <div className="hidden flex-col gap-2 lg:flex">
                            {Array.from({ length: 9 }).map((_, i) => (
                                <Skeleton key={i} className="h-6 w-full" />
                            ))}
                        </div>
                        <div className="flex min-w-0 flex-col gap-4">
                            <Skeleton className="h-16 w-full rounded-xl" />
                            <Skeleton className="h-[60vh] w-full rounded-xl" />
                        </div>
                        <div className="hidden flex-col gap-3 lg:flex">
                            <Skeleton className="h-32 w-full rounded-xl" />
                            <Skeleton className="h-48 w-full rounded-xl" />
                        </div>
                    </div>
                </div>
            </section>
        </div>
    );
}

function ReviewLayout({
    execution,
    runs,
    runsLoading,
    runsHasMore,
    runsCanLoadMore,
    runsLoadingMore,
    runsLoadFailed,
    onLoadMoreRuns,
    reviewStatus,
    fileSuggestions,
    prLevelSuggestions,
    patchFiles,
    commits,
    commitsUnavailable,
    patchesLoading,
    patchesError,
    prNumber,
    repositoryId,
    prUrl,
    repositoryName,
}: {
    execution?: PullRequestExecution;
    /** The PR's review runs loaded so far, newest first. */
    runs: PullRequestExecution[];
    runsLoading: boolean;
    runsHasMore: boolean;
    runsCanLoadMore: boolean;
    runsLoadingMore: boolean;
    runsLoadFailed: boolean;
    onLoadMoreRuns: () => void;
    reviewStatus?: ReviewRunStatus;
    fileSuggestions: any[];
    prLevelSuggestions: any[];
    patchFiles: PullRequestFile[];
    commits: PullRequestCommit[];
    commitsUnavailable: boolean;
    patchesLoading: boolean;
    patchesError?: Error | null;
    prNumber: number;
    repositoryId: string;
    prUrl?: string;
    repositoryName?: string;
}) {
    const { state, dispatch, navigateFile } = useReviewStore();
    // The Kody Runtime tab (screen 8) for whoever can read this repo's Runs.
    // Hidden from an org Kody Runtime (catalog alpha) is not released to.
    const runtimeReleased = isReleasedTo("kodyRuntime", useFeatureFlags());
    const canReadRuntimePermission = usePermission(
        Action.Read,
        ResourceType.RuntimeRun,
        repositoryId,
    );
    const canReadRuntime = runtimeReleased && canReadRuntimePermission;
    const tabs: PrTab[] = canReadRuntime
        ? ["review", "runtime", "commits", "runs"]
        : WEB_TABS;
    // The latest Run, its environment and its regressions: read by the Proof tab badge.
    const queryClient = useQueryClient();
    const prRuntime = usePrRuntime(repositoryId, prNumber, canReadRuntime);
    const latestRuntimeRunId = prRuntime
        ? mainRunOf(prRuntime)?.runId
        : undefined;
    useEffect(() => {
        if (canReadRuntime && latestRuntimeRunId) {
            prefetchRuntimeRun(queryClient, latestRuntimeRunId);
        }
    }, [canReadRuntime, latestRuntimeRunId, queryClient]);
    const [requestedTab, setActiveTab] = useQueryState(
        "tab",
        parseAsStringLiteral([
            "review",
            "commits",
            "runtime",
            "runs",
        ] as const).withDefault("review"),
    );
    const activeTab =
        requestedTab === "runtime" && !canReadRuntime ? "review" : requestedTab;
    // Folder tree vs. role-grouped cohorts. Persisted so the choice sticks
    // across PRs. Applied AFTER mount (not in the initializer) so the server
    // and the first client render agree on the "tree" default — reading
    // localStorage in the initializer would diverge and trip a hydration
    // mismatch. This one-time sync of a client-only preference is the case the
    // set-state-in-effect heuristic doesn't cover, hence the scoped disable.
    const [treeMode, setTreeMode] = useState<FileTreeMode>("tree");
    useEffect(() => {
        const saved = window.localStorage.getItem(FILE_TREE_MODE_KEY);
        // eslint-disable-next-line react-hooks/set-state-in-effect
        if (saved === "grouped" || saved === "tree") setTreeMode(saved);
    }, []);
    const toggleTreeMode = () =>
        setTreeMode((m) => {
            const next = m === "tree" ? "grouped" : "tree";
            window.localStorage.setItem(FILE_TREE_MODE_KEY, next);
            return next;
        });

    // Deep link: /pull-requests/<repo>/<num>?file=<path>&suggestion=<id>
    // Lands the user on the exact finding — scrolls to it and lights it up.
    const searchParams = useSearchParams();
    const deepLinkFile = searchParams.get("file");
    const deepLinkIssue = searchParams.get("suggestion");

    const pr = useMemo(
        () =>
            buildHeaderPrInfo({
                execution,
                patchFiles,
                prNumber,
                repositoryName,
                commitsCount:
                    commitsUnavailable || patchesLoading
                        ? undefined
                        : commits.length,
            }),
        [
            execution,
            patchFiles,
            prNumber,
            repositoryName,
            commits.length,
            commitsUnavailable,
            patchesLoading,
        ],
    );

    // File tree + right-sidebar both want the diff-file metadata and a flat
    // issue list. Use the unfiltered suggestions so badges/counts reflect
    // every finding, not the current severity filter.
    const { files: treeFiles, issues: treeIssues } = useMemo(
        () =>
            adaptForTryDiffViewer({
                patchFiles,
                suggestions: fileSuggestions,
                prLevelSuggestions,
            }),
        [patchFiles, fileSuggestions, prLevelSuggestions],
    );

    // The right rail only ever holds findings on the web app (checks /
    // reviewers / assignees / labels aren't populated here). With zero
    // findings it collapses to a lone "Nothing to flag." box in an empty
    // column, so drop the rail entirely and let the diff column reclaim the
    // width — the all-clear reads off the full-width summary bar instead.
    const hasFindings = treeIssues.length > 0;
    // The rail also holds the Kody Runtime card; without findings or the card
    // it is dropped.
    const showRightRail = hasFindings;

    // Orientation + signal hierarchy for the review header: how far the
    // reviewer has gotten, and how many findings actually need attention vs.
    // are minor. Bucketed case-insensitively so it survives severity casing.
    const viewedCount = useMemo(
        () => treeFiles.filter((f) => state.viewedFiles[f.path]).length,
        [treeFiles, state.viewedFiles],
    );
    // ONE canonical taxonomy for every finding surface (Review-tab badge,
    // summary bar, file tree, rail). All four derive from treeIssues — the
    // findings actually rendered — so their totals can never disagree.
    // bugs = critical/high, flags = everything else (medium/low), matching the
    // rail's tier groups. PR-level findings are in treeIssues too, listed in
    // the rail with no file.
    const bugCount = useMemo(
        () =>
            treeIssues.filter((i) =>
                ["critical", "high"].includes((i.severity ?? "").toLowerCase()),
            ).length,
        [treeIssues],
    );
    const flagCount = treeIssues.length - bugCount;
    const findingsTotal = treeIssues.length;

    const jumpToFile = (path: string) =>
        dispatch({ type: "SELECT_FILE", path });

    // Click on a sidebar finding → land ON that suggestion (not the file top)
    // and pulse it. Targets the `suggestion-<id>` anchor, which is keyed on the
    // finding's own id, so it works even when the finding's file path doesn't
    // match the diff's — the reason clicking used to do nothing. Retries a few
    // frames while the diff finishes mounting.
    const [activeIssueId, setActiveIssueId] = useState<string | null>(null);
    const jumpToIssue = (issue: ReviewIssue) => {
        if (issue.file) dispatch({ type: "SELECT_FILE", path: issue.file });
        const targetId = issue.id
            ? `suggestion-${issue.id}`
            : issue.file
              ? `file-${issue.file}`
              : null;
        if (issue.id) setActiveIssueId(issue.id);
        // A PR-level finding has no anchor in the diff; selecting it unfolds
        // its text in the rail.
        if (!targetId || !issue.file) return;
        let tries = 0;
        const tryScroll = () => {
            const el = document.getElementById(targetId);
            if (el) {
                el.scrollIntoView({ behavior: "smooth", block: "center" });
                return;
            }
            if (tries++ < 60) requestAnimationFrame(tryScroll);
        };
        requestAnimationFrame(tryScroll);
    };

    // Keep the highlight in sync with the URL: navigating to (or away from) a
    // deep-linked finding overrides a stale activeIssueId left by a prior
    // sidebar click, so back/forward doesn't light up the wrong card.
    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setActiveIssueId(deepLinkIssue ?? null);
    }, [deepLinkIssue]);

    // Keyboard shortcuts
    useEffect(() => {
        function handleKeyDown(e: KeyboardEvent) {
            if (
                e.target instanceof HTMLInputElement ||
                e.target instanceof HTMLTextAreaElement
            )
                return;

            switch (e.key) {
                case "j":
                    e.preventDefault();
                    navigateFile("next");
                    break;
                case "k":
                    e.preventDefault();
                    navigateFile("prev");
                    break;
                case "b":
                    e.preventDefault();
                    dispatch({ type: "TOGGLE_SIDEBAR" });
                    break;
                case "Escape":
                    dispatch({ type: "SELECT_FILE", path: null });
                    break;
            }
        }

        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [dispatch, navigateFile]);

    // Deep-link landing: scroll to the target suggestion card (or file) once
    // it mounts. The diff loads async, so poll a few frames until the anchor
    // exists. For a file-only link we also mark it active in the tree.
    useEffect(() => {
        if (!deepLinkFile && !deepLinkIssue) return;
        if (deepLinkFile && !deepLinkIssue) {
            dispatch({ type: "SELECT_FILE", path: deepLinkFile });
        }
        const issueTarget = deepLinkIssue
            ? `suggestion-${deepLinkIssue}`
            : null;
        const fileTarget = deepLinkFile ? `file-${deepLinkFile}` : null;
        let raf = 0;
        let tries = 0;
        const tryScroll = () => {
            const el = issueTarget
                ? document.getElementById(issueTarget)
                : fileTarget
                  ? document.getElementById(fileTarget)
                  : null;
            if (el) {
                el.scrollIntoView({
                    behavior: "smooth",
                    block: issueTarget ? "center" : "start",
                });
                return;
            }
            // ~3s of frames — enough for the provider/diff fetch to land.
            if (tries++ < 180) {
                raf = requestAnimationFrame(tryScroll);
                return;
            }
            // The suggestion card never showed (id drift / filtered out) —
            // fall back to at least landing on the file.
            if (issueTarget && fileTarget) {
                document
                    .getElementById(fileTarget)
                    ?.scrollIntoView({ behavior: "smooth", block: "start" });
            }
        };
        raf = requestAnimationFrame(tryScroll);
        return () => cancelAnimationFrame(raf);
    }, [deepLinkFile, deepLinkIssue, dispatch]);

    const stickyAside =
        "lg:sticky lg:top-4 lg:self-start lg:max-h-[calc(100vh-2rem)] lg:overflow-y-auto kodus-scroll";

    return (
        <div className="kodus-scroll h-full overflow-y-auto bg-[var(--bg)]">
            <section className="px-6 py-6">
                <div className="mx-auto max-w-[1600px]">
                    <NextLink
                        href="/pull-requests"
                        className="mb-4 inline-flex items-center gap-1.5 text-xs text-[var(--text-dim)] transition-colors hover:text-[var(--text-muted)]">
                        <ArrowLeftIcon className="size-3.5" />
                        Pull requests
                    </NextLink>

                    <div
                        className={`grid grid-cols-1 gap-5 transition-[grid-template-columns] duration-200 ease-out ${
                            state.sidebarOpen
                                ? showRightRail
                                    ? "lg:grid-cols-[280px_minmax(0,1fr)_300px]"
                                    : "lg:grid-cols-[280px_minmax(0,1fr)]"
                                : showRightRail
                                  ? "lg:grid-cols-[40px_minmax(0,1fr)_300px]"
                                  : "lg:grid-cols-[40px_minmax(0,1fr)]"
                        }`}>
                        {/* LEFT — file tree / collapsed rail */}
                        <aside className={stickyAside}>
                            {state.sidebarOpen ? (
                                <FileTree
                                    files={treeFiles}
                                    issues={treeIssues}
                                    activePath={state.selectedFilePath}
                                    viewed={state.viewedFiles}
                                    onPick={jumpToFile}
                                    prRef={`PR #${prNumber}`}
                                    mode={treeMode}
                                    onToggleMode={toggleTreeMode}
                                    onHide={() =>
                                        dispatch({ type: "TOGGLE_SIDEBAR" })
                                    }
                                />
                            ) : (
                                <FileTreeRail
                                    fileCount={treeFiles.length}
                                    onShow={() =>
                                        dispatch({ type: "TOGGLE_SIDEBAR" })
                                    }
                                />
                            )}
                        </aside>

                        {/* CENTER — header + diff */}
                        <div className="min-w-0">
                            <PrHeader
                                pr={pr}
                                suggestionCount={findingsTotal}
                                activeTab={activeTab}
                                onTabChange={(tab) => {
                                    if (
                                        tab === "review" ||
                                        tab === "commits" ||
                                        tab === "runtime" ||
                                        tab === "runs"
                                    )
                                        void setActiveTab(tab);
                                }}
                                tabs={tabs}
                                runtimeRegressions={
                                    prRuntime
                                        ? mainRunOf(prRuntime)?.regressions
                                        : undefined
                                }
                                runsCount={
                                    runsHasMore ? undefined : runs.length
                                }
                            />

                            <BusinessLogicCard
                                repositoryId={repositoryId}
                                prNumber={prNumber}
                            />

                            <DecisionCard
                                repositoryId={repositoryId}
                                prNumber={prNumber}
                                repositoryName={repositoryName
                                    ?.split("/")
                                    .pop()}
                                deliveryFailure={
                                    execution?.approvalReasonDeliveryFailure
                                }
                            />

                            {activeTab === "review" && (
                                <LatestRunNotice
                                    run={execution}
                                    hasFindings={findingsTotal > 0}
                                    onSeeRuns={() => setActiveTab("runs")}
                                />
                            )}

                            {activeTab === "review" && (
                                <ReviewProgressBar
                                    viewed={viewedCount}
                                    total={treeFiles.length}
                                    bugs={bugCount}
                                    flags={flagCount}
                                    reviewStatus={reviewStatus}
                                />
                            )}

                            {activeTab === "review" && (
                                <ErrorBoundary FallbackComponent={PanelError}>
                                    <DiffViewer
                                        patchFiles={patchFiles}
                                        patchesLoading={patchesLoading}
                                        patchesError={patchesError}
                                        prNumber={prNumber}
                                        prUrl={prUrl}
                                        repositoryName={repositoryName}
                                        highlightIssueId={
                                            activeIssueId ??
                                            deepLinkIssue ??
                                            undefined
                                        }
                                    />
                                </ErrorBoundary>
                            )}

                            {activeTab === "commits" &&
                                (patchesLoading ? (
                                    <p role="status">Loading commits…</p>
                                ) : commitsUnavailable ? (
                                    <p role="status">
                                        Commit history is unavailable.
                                    </p>
                                ) : (
                                    <CommitsList commits={commits} />
                                ))}

                            {activeTab === "runs" && (
                                <ErrorBoundary FallbackComponent={PanelError}>
                                    <PrRunsTab
                                        runs={runs}
                                        repositoryId={repositoryId}
                                        prNumber={prNumber}
                                        loading={runsLoading}
                                        hasMore={runsHasMore}
                                        canLoadMore={runsCanLoadMore}
                                        loadingMore={runsLoadingMore}
                                        loadFailed={runsLoadFailed}
                                        onLoadMore={onLoadMoreRuns}
                                    />
                                </ErrorBoundary>
                            )}

                            {activeTab === "runtime" && (
                                <ErrorBoundary FallbackComponent={PanelError}>
                                    <PrRuntimeTab
                                        repositoryId={repositoryId}
                                        prNumber={prNumber}
                                        patchFiles={patchFiles}
                                        selectedRunId={
                                            searchParams.get("run") ?? undefined
                                        }
                                        latestRunId={latestRuntimeRunId}
                                    />
                                </ErrorBoundary>
                            )}
                        </div>

                        {/* RIGHT — issues + PR metadata. Reserved only when
                            there are findings to show; otherwise the column is
                            dropped so the diff expands to fill the width. */}
                        {showRightRail && (
                            <aside className={stickyAside}>
                                <ErrorBoundary FallbackComponent={PanelError}>
                                    <RightSidebar
                                        top={null}
                                        pr={pr}
                                        issues={treeIssues}
                                        isCompleted
                                        onJumpToIssue={jumpToIssue}
                                        activeIssueId={activeIssueId}
                                    />
                                </ErrorBoundary>
                            </aside>
                        )}
                    </div>
                </div>
            </section>
        </div>
    );
}

function FileTreeRail({
    fileCount,
    onShow,
}: {
    fileCount: number;
    onShow: () => void;
}) {
    return (
        <button
            type="button"
            onClick={onShow}
            aria-label="Show file tree"
            title="Show file tree (b)"
            className="group flex w-full flex-col items-center gap-3 rounded-lg border border-[var(--border)] bg-[var(--bg-2)]/70 py-3 transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-3)]">
            <span className="inline-flex size-6 items-center justify-center rounded text-[var(--text-muted)] transition-colors group-hover:text-[var(--text)]">
                <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden>
                    <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                    <line x1="9" y1="3" x2="9" y2="21" />
                    <polyline points="14 9 17 12 14 15" />
                </svg>
            </span>
            <span
                className="text-3xs font-mono tracking-[0.16em] text-[var(--text-dim)] uppercase transition-colors group-hover:text-[var(--text-muted)]"
                style={{
                    writingMode: "vertical-rl",
                    transform: "rotate(180deg)",
                }}>
                {fileCount} file{fileCount === 1 ? "" : "s"}
            </span>
        </button>
    );
}
