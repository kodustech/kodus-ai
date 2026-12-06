"use client";

import { Fragment, useState, type ReactNode } from "react";
import { RuntimeDisclosure } from "@components/runtime/disclosure";
import { MintedEvidenceLink } from "@components/runtime/evidence-link";
import { Metric } from "@components/runtime/section";
import { StatusChip, TONE_TEXT_CLASS } from "@components/runtime/status-chip";
import { Button } from "@components/ui/button";
import { Heading } from "@components/ui/heading";
import {
    Table,
    TableBody,
    TableCell,
    TableContainer,
    TableHead,
    TableHeader,
    TableRow,
} from "@components/ui/table";
import { toast } from "@components/ui/toaster/use-toast";
import { usePermissionOnEvery } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { getRunSuiteArtifactUrl } from "@services/runtime/api";
import type {
    RuntimeRun,
    RuntimeSuiteFailure,
    RuntimeSuiteRun,
    RuntimeSuiteSpec,
} from "@services/runtime/contracts";
import { formatDurationMs, shortSha } from "@services/runtime/format";
import type { Tone } from "@services/runtime/labels";
import { repositoryIdsOfRun } from "@services/runtime/model/environment-repositories";
import { runtimeErrorMessage } from "@services/runtime/model/errors";
import {
    artifactLabel,
    droppedArtifactsLine,
    attemptsLine,
    failureGroups,
    mainLine,
    serviceDownLines,
    shardBlockerLines,
    specCounts,
    specResultLabel,
    specRows,
    suiteFacts,
    suiteTimeSplit,
    suiteVerdict,
    whySpecs,
    type SpecFilter,
    type TimeSegment,
} from "@services/runtime/model/suite";
import { useRetryRunSuite } from "@services/runtime/queries";
import {
    CircleAlertIcon,
    CircleCheckIcon,
    LoaderCircleIcon,
    RotateCcwIcon,
    SearchIcon,
    TriangleAlertIcon,
} from "lucide-react";
import { cn } from "src/core/utils/components";

// The Run page's "e2e suite" tab (docs/runtime/e2e-suites.md section 13): the verdict first, four facts, the failed tests by whose fault they
// are, then the details. The words come from services/runtime/model/suite.ts; the API sends fields.

const PANEL: Record<Tone, string> = {
    danger: "border-danger/30 bg-danger/10",
    warning: "border-warning/30 bg-warning/10",
    success: "border-success/30 bg-success/10",
    info: "border-info/30 bg-info/10",
    alert: "border-alert/30 bg-alert/10",
    neutral: "border-card-lv3 bg-card-lv2",
};

const ICON: Record<Tone, ReactNode> = {
    danger: <CircleAlertIcon aria-hidden className="size-6 shrink-0" />,
    warning: <TriangleAlertIcon aria-hidden className="size-6 shrink-0" />,
    success: <CircleCheckIcon aria-hidden className="size-6 shrink-0" />,
    info: <LoaderCircleIcon aria-hidden className="size-6 shrink-0" />,
    alert: <TriangleAlertIcon aria-hidden className="size-6 shrink-0" />,
    neutral: <CircleAlertIcon aria-hidden className="size-6 shrink-0" />,
};

/** "Re-run failed": the specs that did not pass, run again as a suite run of their own. Only for who may run the Run again. */
const RetryFailedButton = ({ run }: { run: RuntimeRun }) => {
    const retry = useRetryRunSuite();
    return (
        <Button
            size="md"
            variant="secondary"
            leftIcon={<RotateCcwIcon />}
            loading={retry.isPending}
            onClick={() =>
                retry.mutate(run.runId, {
                    onSuccess: () =>
                        toast({
                            variant: "success",
                            title: "Re-run queued",
                            description:
                                "The failed specs are queued. Results will appear in the pull request checks.",
                        }),
                    onError: (error) =>
                        toast({
                            variant: "danger",
                            title: "Couldn't re-run the failed specs",
                            description: runtimeErrorMessage(error, {
                                fallback: "Try again in a moment.",
                                403: "Only people allowed to ask @kody runtime on this repository can run it again.",
                                409: "The flow run is still in progress, or nothing is left to run again.",
                            }),
                        }),
                })
            }>
            Re-run failed
        </Button>
    );
};

const DroppedArtifacts = ({
    dropped,
}: {
    dropped: Record<string, number> | undefined;
}) => {
    const line = droppedArtifactsLine(dropped);
    return line ? (
        <span className="text-text-tertiary text-xs">{line}</span>
    ) : null;
};

const ArtifactLinks = ({
    runId,
    failure,
}: {
    runId: string;
    failure: RuntimeSuiteFailure;
}) =>
    failure.artifacts.length > 0 || failure.artifactsDropped ? (
        <div className="flex flex-wrap gap-x-4 gap-y-1">
            {failure.artifacts.map((a) => (
                <MintedEvidenceLink
                    key={a.name}
                    what={{ runId, spec: failure.spec, name: a.name }}
                    mint={() =>
                        getRunSuiteArtifactUrl({
                            runId,
                            spec: failure.spec,
                            name: a.name,
                        })
                    }>
                    {artifactLabel(a.name)}
                </MintedEvidenceLink>
            ))}
            <DroppedArtifacts dropped={failure.artifactsDropped} />
        </div>
    ) : null;

const FailureItem = ({
    runId,
    failure,
    label,
    tone,
    open,
}: {
    runId: string;
    failure: RuntimeSuiteFailure;
    label: string;
    tone: Tone;
    open: boolean;
}) => (
    <details
        open={open}
        className={cn(
            "group/failure bg-card-lv1 rounded-xl border",
            tone === "danger" ? "border-danger/30" : "border-card-lv3",
        )}>
        <summary className="focus-visible:ring-ring flex cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 rounded-xl px-4 py-3 hover:brightness-120 focus-visible:ring-3 focus-visible:outline-none [&::-webkit-details-marker]:hidden">
            <StatusChip tone={tone}>{label}</StatusChip>
            <span className="text-text-primary text-sm font-semibold">
                {failure.title || "The spec did not report"}
            </span>
            <span className="text-text-tertiary font-mono text-xs">
                {failure.spec}
            </span>
        </summary>
        <div className="flex flex-col gap-3 px-4 pb-4">
            {failure.error && (
                <pre className="bg-card-lv2 text-text-primary overflow-x-auto rounded-lg px-3 py-2 font-mono text-xs break-words whitespace-pre-wrap">
                    {failure.error}
                </pre>
            )}
            <dl className="grid gap-2 text-sm sm:grid-cols-2 lg:grid-cols-3">
                <div>
                    <span className="text-text-tertiary">This PR</span> ·{" "}
                    {attemptsLine(failure.pr)}
                </div>
                <div>
                    <span className="text-text-tertiary">
                        {failure.main
                            ? `main ${shortSha(failure.main.sha)}`
                            : "main"}
                    </span>{" "}
                    · {mainLine(failure)}
                </div>
                {failure.reachedBy.length > 0 && (
                    <div>
                        <span className="text-text-tertiary">Reached by</span> ·{" "}
                        <span className="font-mono text-xs">
                            {failure.reachedBy.join(", ")}
                        </span>
                    </div>
                )}
            </dl>
            <ArtifactLinks runId={runId} failure={failure} />
        </div>
    </details>
);

const SEGMENT_CLASS: Record<TimeSegment["key"], string> = {
    start: "bg-card-lv3",
    list: "bg-info/50",
    boot: "bg-info",
    setup: "bg-warning",
    specs: "bg-success",
    results: "bg-alert",
    rest: "bg-card-lv3",
};

/** Where the run's wall time went: one bar along the host that finished last, then each host's own boot, app and specs. */
const TimeSplit = ({ suite }: { suite: RuntimeSuiteRun }) => {
    const split = suiteTimeSplit(suite);
    if (!split) return null;
    const specsMs = split.segments.find((s) => s.key === "specs")?.ms;
    return (
        <section
            aria-label="Where the time went"
            className="bg-card-lv1 flex flex-col gap-3 rounded-xl px-6 py-5">
            <div className="flex flex-wrap items-baseline gap-x-2">
                <Heading variant="h2" className="text-base">
                    Where the {formatDurationMs(split.totalMs)} went
                </Heading>
                {specsMs !== undefined && (
                    <span className="text-text-secondary text-sm">
                        · the specs themselves took {formatDurationMs(specsMs)}
                    </span>
                )}
            </div>
            <div
                role="img"
                aria-label={split.segments
                    .map((s) => `${s.label} ${formatDurationMs(s.ms)}`)
                    .join(", ")}
                className="bg-card-lv2 flex h-3 overflow-hidden rounded-full">
                {split.segments.map((s) => (
                    <div
                        key={s.key}
                        title={`${s.label} · ${formatDurationMs(s.ms)}`}
                        className={SEGMENT_CLASS[s.key]}
                        style={{ width: `${(s.ms / split.totalMs) * 100}%` }}
                    />
                ))}
            </div>
            <ul className="text-text-secondary flex flex-wrap gap-x-5 gap-y-1 text-xs">
                {split.segments.map((s) => (
                    <li key={s.key} className="flex items-center gap-1.5">
                        <span
                            aria-hidden
                            className={cn(
                                "size-2.5 rounded-sm",
                                SEGMENT_CLASS[s.key],
                            )}
                        />
                        {s.label}{" "}
                        <span className="text-text-primary tabular-nums">
                            {formatDurationMs(s.ms)}
                        </span>
                    </li>
                ))}
            </ul>
            <ul className="text-text-secondary flex flex-col gap-1 text-sm">
                {split.hosts.map((h) => (
                    <li key={h.label} className="tabular-nums">
                        <span className="text-text-primary font-medium">
                            {h.label}
                        </span>{" "}
                        · {h.specs === 1 ? "1 spec" : `${h.specs} specs`}
                        {h.bootMs !== undefined && (
                            <> · boot {formatDurationMs(h.bootMs)}</>
                        )}
                        {h.setupMs !== undefined && (
                            <> · app up {formatDurationMs(h.setupMs)}</>
                        )}
                        {h.specsMs !== undefined && (
                            <> · specs {formatDurationMs(h.specsMs)}</>
                        )}
                    </li>
                ))}
            </ul>
            {!split.complete && (
                <p className="text-text-tertiary text-xs">
                    This run did not record when its specs started, so the last
                    part covers the app, the specs and the results together.
                </p>
            )}
        </section>
    );
};

const ATTEMPT_CLASS: Record<string, string> = {
    passed: "bg-success",
    failed: "bg-danger",
    skipped: "bg-card-lv3",
};

const Attempts = ({ attempts }: { attempts: readonly string[] }) => (
    <span
        className="inline-flex gap-0.5 align-middle"
        aria-label={`Tries: ${attempts.join(", ")}`}>
        {attempts.map((a, i) => (
            <span
                key={i}
                title={a}
                className={cn(
                    "size-2.5 rounded-[3px]",
                    ATTEMPT_CLASS[a] ?? "bg-card-lv3",
                )}
            />
        ))}
    </span>
);

/** The tries of a spec as one strip: its test that failed (the one worth seeing), else the one with the most tries. */
const triesOf = (r: RuntimeSuiteSpec): string[] => {
    const failed = r.tests.filter((t) => t.attempts.includes("failed"));
    const pool = failed.length > 0 ? failed : r.tests;
    let most: string[] = [];
    for (const t of pool) {
        // The tries come off the wire: take them only as a list of strings.
        if (!Array.isArray(t.attempts)) continue;
        const tries = t.attempts.map((a) => String(a));
        if (tries.length > most.length) most = tries;
    }
    return most;
};

const FILTERS: Array<{ value: SpecFilter; label: string }> = [
    { value: "all", label: "All" },
    { value: "failed", label: "Failed" },
    { value: "flaky", label: "Flaky" },
    { value: "passed", label: "Passed" },
    { value: "skipped", label: "Skipped" },
];

/** Every spec of the first pass: filter, search, and open one for its tests, tries and files. */
const SpecsTable = ({
    run,
    suite,
    embedded = false,
}: {
    run: RuntimeRun;
    suite: RuntimeSuiteRun;
    embedded?: boolean;
}) => {
    const counts = specCounts(suite);
    const [filter, setFilter] = useState<SpecFilter>("all");
    const [query, setQuery] = useState("");
    const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
    if (counts.all === 0) return null;
    const rows = specRows(suite, filter, query);
    const longest = Math.max(1, ...suite.specRows.map((r) => r.durationMs));
    const toggle = (spec: string) =>
        setOpen((prev) => {
            const next = new Set(prev);
            if (next.has(spec)) next.delete(spec);
            else next.add(spec);
            return next;
        });
    return (
        <section aria-label="Specs" className="flex flex-col gap-3">
            {!embedded && (
                <Heading variant="h2" className="text-base">
                    Specs
                </Heading>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div
                    role="group"
                    aria-label="Show"
                    className="border-card-lv3/60 bg-card-lv2/70 inline-flex flex-wrap items-center gap-0.5 rounded-lg border p-0.5">
                    {FILTERS.filter(
                        (f) => f.value === "all" || counts[f.value] > 0,
                    ).map((f) => {
                        const active = filter === f.value;
                        return (
                            <button
                                key={f.value}
                                type="button"
                                aria-pressed={active}
                                onClick={() => setFilter(f.value)}
                                className={cn(
                                    "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors",
                                    active
                                        ? "bg-card-lv3 text-text-primary shadow-xs"
                                        : "text-text-secondary hover:text-text-primary",
                                )}>
                                {f.label} {counts[f.value]}
                            </button>
                        );
                    })}
                </div>
                <div className="relative w-full sm:w-64">
                    <SearchIcon
                        aria-hidden
                        className="text-text-tertiary pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2"
                    />
                    <input
                        type="search"
                        aria-label="Search a spec or a test"
                        placeholder="Filter specs…"
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        className="border-card-lv3/60 bg-card-lv2/70 text-text-primary placeholder:text-text-tertiary focus:border-primary-light/60 h-8 w-full rounded-lg border pr-3 pl-8 text-xs outline-none transition-colors"
                    />
                </div>
            </div>
            <TableContainer>
                <Table>
                    <TableHeader>
                        <TableRow>
                            <TableHead>Spec</TableHead>
                            <TableHead>Result</TableHead>
                            <TableHead>Tries</TableHead>
                            <TableHead>Host</TableHead>
                            <TableHead className="text-right">Time</TableHead>
                        </TableRow>
                    </TableHeader>
                    <TableBody>
                        {rows.length === 0 && (
                            <TableRow>
                                <TableCell
                                    colSpan={5}
                                    className="text-text-secondary">
                                    No spec matches.
                                </TableCell>
                            </TableRow>
                        )}
                        {rows.map((r) => {
                            const result = specResultLabel(r);
                            const isOpen = open.has(r.spec);
                            return (
                                <Fragment key={r.spec}>
                                    <TableRow
                                        tabIndex={0}
                                        aria-expanded={isOpen}
                                        className="cursor-pointer"
                                        onClick={() => toggle(r.spec)}
                                        onKeyDown={(e) => {
                                            if (
                                                e.key === "Enter" ||
                                                e.key === " "
                                            ) {
                                                e.preventDefault();
                                                toggle(r.spec);
                                            }
                                        }}>
                                        <TableCell className="font-mono text-xs break-all">
                                            {r.spec}
                                        </TableCell>
                                        <TableCell>
                                            <StatusChip tone={result.tone}>
                                                {result.label}
                                            </StatusChip>
                                        </TableCell>
                                        <TableCell>
                                            <Attempts attempts={triesOf(r)} />
                                        </TableCell>
                                        <TableCell className="tabular-nums">
                                            {r.shard + 1}
                                        </TableCell>
                                        <TableCell className="text-right font-mono text-xs whitespace-nowrap tabular-nums">
                                            <span
                                                aria-hidden
                                                className="bg-info/60 mr-2 inline-block h-1.5 rounded-full align-middle"
                                                style={{
                                                    width: `${Math.max(4, (r.durationMs / longest) * 64)}px`,
                                                }}
                                            />
                                            {formatDurationMs(r.durationMs)}
                                        </TableCell>
                                    </TableRow>
                                    {isOpen && (
                                        <TableRow className="bg-card-lv2 hover:bg-card-lv2">
                                            <TableCell colSpan={5}>
                                                <div className="flex flex-col gap-2 py-1">
                                                    {r.tests.length === 0 && (
                                                        <span className="text-text-secondary text-sm">
                                                            The runner reported
                                                            no test for this
                                                            spec.
                                                        </span>
                                                    )}
                                                    {r.tests.map((t) => (
                                                        <div
                                                            key={t.title}
                                                            className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                                                            <Attempts
                                                                attempts={
                                                                    t.attempts
                                                                }
                                                            />
                                                            <span className="text-text-primary">
                                                                {t.title}
                                                            </span>
                                                            {t.attempts.length >
                                                                1 && (
                                                                <span className="text-text-tertiary text-xs">
                                                                    {
                                                                        t
                                                                            .attempts
                                                                            .length
                                                                    }{" "}
                                                                    tries
                                                                </span>
                                                            )}
                                                        </div>
                                                    ))}
                                                    {r.artifacts.length > 0 && (
                                                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
                                                            {r.artifacts.map(
                                                                (name) => (
                                                                    <MintedEvidenceLink
                                                                        key={
                                                                            name
                                                                        }
                                                                        what={{
                                                                            runId: run.runId,
                                                                            spec: r.spec,
                                                                            name,
                                                                        }}
                                                                        mint={() =>
                                                                            getRunSuiteArtifactUrl(
                                                                                {
                                                                                    runId: run.runId,
                                                                                    spec: r.spec,
                                                                                    name,
                                                                                },
                                                                            )
                                                                        }>
                                                                        {artifactLabel(
                                                                            name,
                                                                        )}
                                                                    </MintedEvidenceLink>
                                                                ),
                                                            )}
                                                        </div>
                                                    )}
                                                    <DroppedArtifacts
                                                        dropped={
                                                            r.artifactsDropped
                                                        }
                                                    />
                                                </div>
                                            </TableCell>
                                        </TableRow>
                                    )}
                                </Fragment>
                            );
                        })}
                    </TableBody>
                </Table>
            </TableContainer>
        </section>
    );
};

const QuarantineBanner = ({
    decisions,
}: {
    decisions: NonNullable<RuntimeSuiteRun["quarantineDecisions"]>;
}) => {
    const executed = decisions.filter((d) => d.executed).length;
    const suppressed = decisions.reduce(
        (count, d) => count + d.suppressedTitles.length,
        0,
    );
    const withNew = decisions.filter((d) => d.newTitles.length > 0);
    return (
        <section
            aria-label="Quarantine decisions"
            className="border-card-lv3/50 bg-card-lv2/55 flex flex-col gap-1.5 rounded-lg border px-3.5 py-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-text-secondary font-medium">
                    {executed} quarantined specs executed · {suppressed}{" "}
                    failures suppressed
                </span>
                <span className="text-text-tertiary">
                    Did not block this PR
                </span>
            </div>
            {withNew.map((decision) => (
                <p
                    key={decision.spec}
                    className="text-danger font-medium">
                    New failures in {decision.spec}:{" "}
                    {decision.newTitles.join(", ")}
                </p>
            ))}
        </section>
    );
};

function suiteCountsSummary(suite: RuntimeSuiteRun): string {
    const parts: string[] = [];
    if (suite.totals.passed > 0) parts.push(`${suite.totals.passed} passed`);
    if (suite.classes.regression > 0)
        parts.push(
            `${suite.classes.regression} ${suite.classes.regression === 1 ? "regression" : "regressions"}`,
        );
    const nonBlocking =
        suite.classes.preExisting + suite.classes.flaky;
    if (nonBlocking > 0) parts.push(`${nonBlocking} known`);
    if (suite.classes.unclassified > 0)
        parts.push(`${suite.classes.unclassified} unclassified`);
    if (parts.length === 0)
        return `${suite.specs.ran} of ${suite.specs.total} specs`;
    return parts.join(" · ");
}

export const RunSuiteTab = ({
    run,
    suite,
    variant = "full",
}: {
    run: RuntimeRun;
    suite: RuntimeSuiteRun;
    /** "pr" renders a compact, dev-focused Flows card for the PR Proof tab (no machine time or infra clutter). */
    variant?: "full" | "pr";
}) => {
    const canRetry = usePermissionOnEvery(
        Action.Create,
        ResourceType.RuntimeRun,
        repositoryIdsOfRun(run),
    );
    const verdict = suiteVerdict(suite);
    const groups = failureGroups(suite);
    const why = whySpecs(suite);
    const blockers = shardBlockerLines(suite);
    const serviceDown = serviceDownLines(suite);
    // Only the first failed test opens, and only when it is a regression.
    const opened =
        groups[0]?.group === "regression" ? groups[0].items[0] : undefined;

    if (variant === "pr") {
        const specCount = suite.specRows.length || suite.specs.ran;
        return (
            <div className="border-card-lv3/60 bg-card-lv1 flex flex-col overflow-hidden rounded-xl border">
                <section
                    aria-label="Verdict"
                    className="border-card-lv3/45 flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5">
                        <span className="text-text-primary text-sm font-semibold">
                            Flows
                        </span>
                        <StatusChip tone={verdict.tone}>
                            {verdict.title}
                        </StatusChip>
                        <span className="text-text-secondary text-xs">
                            {suiteCountsSummary(suite)}
                        </span>
                    </div>
                    {suite.canRetry && canRetry && (
                        <RetryFailedButton run={run} />
                    )}
                </section>

                <div className="flex flex-col gap-3 px-4 py-3.5">
                    {groups.length > 0 && (
                        <section
                            aria-label="Failed tests"
                            className="flex flex-col gap-2.5">
                            {groups.flatMap((g) =>
                                g.items.map((f) => (
                                    <FailureItem
                                        key={`${f.spec}\u0000${f.title}`}
                                        runId={run.runId}
                                        failure={f}
                                        label={g.label}
                                        tone={g.tone}
                                        open={f === opened}
                                    />
                                )),
                            )}
                        </section>
                    )}

                    {groups.length === 0 && (
                        <p className="text-text-secondary text-xs">
                            {verdict.sentence}
                        </p>
                    )}

                    {!!suite.quarantineDecisions?.length && (
                        <QuarantineBanner
                            decisions={suite.quarantineDecisions}
                        />
                    )}

                    {blockers.length > 0 && (
                        <section
                            aria-label="Shards that did not start"
                            className="flex flex-col gap-1 text-xs">
                            <span className="text-text-primary font-medium">
                                Shards that did not start
                            </span>
                            <ul className="text-text-secondary flex flex-col gap-1">
                                {blockers.map((l) => (
                                    <li key={l.key}>{l.text}</li>
                                ))}
                            </ul>
                        </section>
                    )}

                    {serviceDown.length > 0 && (
                        <section
                            aria-label="Service problems"
                            className="flex flex-col gap-1 text-xs">
                            <span className="text-text-primary font-medium">
                                Service problems
                            </span>
                            <ul className="text-text-secondary flex flex-col gap-1">
                                {serviceDown.map((l) => (
                                    <li key={l.key}>{l.text}</li>
                                ))}
                            </ul>
                        </section>
                    )}
                </div>

                {suite.specRows.length > 0 && (
                    <details className="group border-card-lv3/45 border-t text-xs">
                        <summary className="hover:bg-card-lv2/30 flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-2.5 outline-none transition-colors [&::-webkit-details-marker]:hidden">
                            <span className="text-text-secondary font-medium">
                                All {specCount}{" "}
                                {specCount === 1 ? "spec" : "specs"}
                            </span>
                            <span className="text-text-tertiary">
                                {suite.totals.passed} passed
                            </span>
                        </summary>
                        <div className="border-card-lv3/45 bg-background/35 border-t p-3">
                            <SpecsTable run={run} suite={suite} embedded />
                        </div>
                    </details>
                )}
            </div>
        );
    }

    return (
        <div className="flex flex-col gap-6">
            <section
                aria-label="Verdict"
                className={cn(
                    "flex flex-wrap items-start gap-4 rounded-xl border p-5",
                    PANEL[verdict.tone],
                )}>
                <span className={TONE_TEXT_CLASS[verdict.tone]}>
                    {ICON[verdict.tone]}
                </span>
                <div className="flex min-w-0 flex-1 basis-96 flex-col gap-1">
                    <Heading variant="h2" className="text-lg">
                        {verdict.title}
                    </Heading>
                    <p className="text-text-secondary text-sm">
                        {verdict.sentence}
                    </p>
                </div>
                {suite.canRetry && canRetry && <RetryFailedButton run={run} />}
            </section>

            <section
                aria-label="Key facts"
                className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
                {suiteFacts(suite).map((f) => (
                    <Metric
                        key={f.label}
                        label={f.label}
                        value={f.value}
                        hint={f.hint}
                    />
                ))}
            </section>

            {!!suite.quarantineDecisions?.length && (
                <QuarantineBanner decisions={suite.quarantineDecisions} />
            )}

            {groups.length > 0 && (
                <section
                    aria-label="Failed tests"
                    className="flex flex-col gap-3">
                    <Heading variant="h2" className="text-base">
                        Failed tests
                    </Heading>
                    {groups.flatMap((g) =>
                        g.items.map((f) => (
                            <FailureItem
                                key={`${f.spec}\u0000${f.title}`}
                                runId={run.runId}
                                failure={f}
                                label={g.label}
                                tone={g.tone}
                                open={f === opened}
                            />
                        )),
                    )}
                </section>
            )}

            {blockers.length > 0 && (
                <section
                    aria-label="Shards that did not start"
                    className="flex flex-col gap-2">
                    <Heading variant="h2" className="text-base">
                        Shards that did not start
                    </Heading>
                    <ul className="text-text-secondary flex flex-col gap-1 text-sm">
                        {blockers.map((l) => (
                            <li key={l.key}>{l.text}</li>
                        ))}
                    </ul>
                </section>
            )}

            {serviceDown.length > 0 && (
                <section
                    aria-label="Service problems"
                    className="flex flex-col gap-2">
                    <Heading variant="h2" className="text-base">
                        Service problems
                    </Heading>
                    <ul className="text-text-secondary flex flex-col gap-1 text-sm">
                        {serviceDown.map((l) => (
                            <li key={l.key}>{l.text}</li>
                        ))}
                    </ul>
                </section>
            )}

            <SpecsTable run={run} suite={suite} />

            <section aria-label="Details" className="flex flex-col gap-3">
                <Heading variant="h2" className="text-base">
                    Advanced
                </Heading>
                <RuntimeDisclosure
                    title="Machine time"
                    summary="Host and shard timing breakdown">
                    <TimeSplit suite={suite} />
                </RuntimeDisclosure>
                <RuntimeDisclosure title={why.title} summary={why.summary}>
                    {why.rows.length > 0 && (
                        <ul className="flex flex-col gap-1 font-mono text-xs">
                            {why.rows.map((r) => (
                                <li key={r.file}>
                                    {r.file} → {r.specs}
                                </li>
                            ))}
                        </ul>
                    )}
                    {why.note && (
                        <p className="text-text-secondary max-w-3xl text-sm">
                            {why.note}
                        </p>
                    )}
                </RuntimeDisclosure>
            </section>
        </div>
    );
};
