"use client";

import { useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { Button } from "@components/ui/button";
import type {
    FindingFeedback,
    FindingFeedbackValue,
} from "@services/runtime/contracts";
import { formatDurationMs, shortSha } from "@services/runtime/format";
import { RUN_PATH_OUTCOME_META } from "@services/runtime/labels";
import {
    baseVersionLabel,
    comparisonSideLabel,
} from "@services/runtime/model/base-version";
import type { BootFailureView } from "@services/runtime/model/boot-failure";
import { hasBrowserEvidence } from "@services/runtime/model/browser-evidence";
import { codeRefOf } from "@services/runtime/model/code-ref";
import { hunkAround, type HunkLine } from "@services/runtime/model/diff-hunk";
import {
    findingHeadline,
    findingProof,
    findingSideStatus,
    leafSentence,
    statusLabel,
} from "@services/runtime/model/finding-headline";
import type { Finding, FindingSide } from "@services/runtime/model/findings";
import { hasLaneEvents } from "@services/runtime/model/replay-lanes";
import { plainText } from "@services/runtime/model/rich-text";
import { whatHappened } from "@services/runtime/model/what-happened";
import {
    AlertTriangleIcon,
    CheckCircle2Icon,
    CheckIcon,
    ChevronRightIcon,
    CopyIcon,
} from "lucide-react";
import { cn } from "src/core/utils/components";

import { BrowserEvidence } from "./browser-evidence";
import { EvidenceLink } from "./evidence-link";
import { IntendedNote } from "./intended-note";
import { ReplayLanesView } from "./replay-lanes";
import { ReproduceFinding } from "./reproduce-finding";
import { ResponseDiffTable } from "./response-diff";
import { RichTextView } from "./rich-text";
import { StatusChip } from "./status-chip";
import { PathFeedback } from "./tested-paths";
import { ViaNote } from "./via-note";

/** What one side answered, round by round, with its raw evidence. */
const HttpOrExecAnswer = ({
    runId,
    side,
    highlight,
    baseLabel,
}: {
    runId: string;
    side: FindingSide;
    /** Draw this PR's answer as the regression. */
    highlight: boolean;
    baseLabel: string;
}) => (
    <div className="bg-card-lv2 flex min-w-0 flex-col gap-2 rounded-xl p-4">
        <span className="text-text-tertiary text-xs">
            {comparisonSideLabel(side.side, baseLabel)} · {shortSha(side.sha)} ·{" "}
            {side.rounds.length === 1
                ? "1 attempt"
                : `${side.rounds.length} attempts`}
        </span>
        <span
            className={cn(
                "font-mono text-lg font-semibold",
                highlight && side.side === "pr"
                    ? "text-danger"
                    : "text-text-primary",
            )}>
            {side.answer}
        </span>
        {side.rounds.length > 0 && (
            <ol className="flex flex-col gap-1 font-mono text-xs">
                {side.rounds.map((r) => (
                    <li
                        key={r.stepId}
                        className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span className="text-text-tertiary">
                            attempt {r.round}
                        </span>
                        <span
                            className={cn(
                                r.lost ? "text-danger" : "text-text-primary",
                            )}>
                            {r.answer}
                        </span>
                        {r.durationMs !== undefined && (
                            <span className="text-text-tertiary">
                                {formatDurationMs(r.durationMs)}
                            </span>
                        )}
                        {r.answer !== "running" && (
                            <EvidenceLink
                                runId={runId}
                                stepId={r.stepId}
                                side={side.side}>
                                Raw response
                                <span className="sr-only">
                                    {" "}
                                    of{" "}
                                    {comparisonSideLabel(side.side, baseLabel)},
                                    attempt {r.round}
                                </span>
                            </EvidenceLink>
                        )}
                    </li>
                ))}
            </ol>
        )}
        {side.rounds.length > 1 && (
            <span className="text-text-secondary text-xs">
                {side.steady
                    ? "Same answer every attempt"
                    : "The answer changed between attempts"}
            </span>
        )}
    </div>
);

/** A finding's id on the page: the verdict card's "Open the finding" points at it. */
export const findingAnchorId = (probeId: string) =>
    `finding-${probeId.replace(/[^a-zA-Z0-9_-]/g, "-")}`;

/** The browser step (0-based) a URL asks for on this finding: `?step=4#finding-…` (1-based, like the page). */
export const linkedStepOf = (href: string, probeId: string) => {
    const url = new URL(href);
    if (url.hash.slice(1) !== findingAnchorId(probeId)) return undefined;
    const n = Number(url.searchParams.get("step"));
    return Number.isInteger(n) && n >= 1 ? n - 1 : undefined;
};

const onHashChange = (change: () => void) => {
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
};

/**
 * The step a link from the PR comment asked for, so the recordings open at the
 * step that failed. Nothing on the server: the URL's fragment never reaches it.
 */
export const useLinkedStep = (probeId: string) =>
    useSyncExternalStore(
        onHashChange,
        () => linkedStepOf(window.location.href, probeId),
        () => undefined,
    );

/**
 * The evidence of a finding, by kind: an HTTP answer or a command's exit
 * code on each side, attempt by attempt; a browser probe (ADR-071) adds its
 * steps, screenshots, recordings and page log, all from the evidence origin.
 */
export const FindingEvidence = ({
    runId,
    finding,
    highlight,
    showBrowser = true,
}: {
    runId: string;
    finding: Finding;
    /** Draw this PR's answer as the regression. */
    highlight: boolean;
    showBrowser?: boolean;
}) => {
    switch (finding.evidenceKind) {
        case "http":
        case "exec":
        case "unknown":
            return (
                <div className="flex flex-col gap-3">
                    <div className="grid gap-3 md:grid-cols-2">
                        <HttpOrExecAnswer
                            runId={runId}
                            side={finding.base}
                            baseLabel={finding.baseLabel ?? baseVersionLabel()}
                            highlight={highlight}
                        />
                        <HttpOrExecAnswer
                            runId={runId}
                            side={finding.pr}
                            baseLabel={finding.baseLabel ?? baseVersionLabel()}
                            highlight={highlight}
                        />
                    </div>
                    {showBrowser &&
                        finding.lanes &&
                        hasBrowserEvidence(finding.lanes) && (
                            <BrowserEvidence
                                runId={runId}
                                lanes={finding.lanes}
                                baseLabel={finding.baseLabel}
                            />
                        )}
                </div>
            );
    }
};

/** The chip of a finding: what the verdict counted, or new behavior the PR announced. */
const chipOf = (finding: Finding) =>
    finding.matchesExpectation
        ? { tone: "alert" as const, label: "New behavior · confirm it" }
        : RUN_PATH_OUTCOME_META[finding.intended ? "intended" : "regression"];

/** The changed line a finding hit, with the patch lines around it when the page has them. */
const WhereChanged = ({
    codeRef,
    hunk,
}: {
    codeRef: { label: string; href?: string };
    hunk?: HunkLine[];
}) => (
    <section
        aria-label="Where"
        className="border-card-lv3/55 bg-card-lv2/40 overflow-hidden rounded-xl border">
        <div className="border-card-lv3/45 bg-card-lv2/70 flex items-center justify-between gap-2 border-b px-3.5 py-2 text-xs">
            <span className="text-text-secondary flex items-center gap-1.5">
                <span>Changed in</span>
                {codeRef.href ? (
                    <a
                        href={codeRef.href}
                        target="_blank"
                        rel="noreferrer noopener"
                        className="text-primary-light font-mono font-medium underline-offset-2 hover:underline">
                        {codeRef.label}
                    </a>
                ) : (
                    <span className="text-text-primary font-mono font-medium">
                        {codeRef.label}
                    </span>
                )}
            </span>
        </div>
        {hunk && (
            <pre className="overflow-x-auto py-2 font-mono text-xs leading-5">
                {hunk.map((row, i) => (
                    <div
                        key={i}
                        data-hit={row.hit || undefined}
                        className={cn(
                            "flex gap-3 px-3.5 py-0.5",
                            row.kind === "add" &&
                                "bg-success/[0.07] text-success",
                            row.kind === "del" &&
                                "bg-danger/[0.08] text-danger",
                            row.hit &&
                                "bg-danger/[0.14] ring-danger/25 font-semibold ring-1 ring-inset",
                        )}>
                        <span
                            aria-hidden
                            className="text-text-tertiary w-8 shrink-0 text-right select-none">
                            {row.line ?? ""}
                        </span>
                        <span aria-hidden className="w-3 shrink-0 select-none">
                            {row.kind === "add"
                                ? "+"
                                : row.kind === "del"
                                  ? "-"
                                  : " "}
                        </span>
                        <span className="sr-only">
                            {row.kind === "add"
                                ? "Added"
                                : row.kind === "del"
                                  ? "Removed"
                                  : "Unchanged"}
                            {row.hit ? ", the line Kody hit" : ""}:
                        </span>
                        <span className="whitespace-pre">{row.text}</span>
                    </div>
                ))}
            </pre>
        )}
    </section>
);

const ComparisonAnswer = ({
    side,
    label,
    highlight,
}: {
    side: FindingSide;
    label: string;
    highlight: boolean;
}) => {
    const status = findingSideStatus(side);
    const attempts = side.rounds.filter(
        (round) => round.answer !== "not recorded",
    );
    const varied = attempts.length > 1 && !side.steady;
    const isOk = status !== undefined && status >= 200 && status < 300;
    const isErr = status !== undefined && status >= 400;
    const statusText =
        status !== undefined
            ? varied
                ? "Mixed responses"
                : statusLabel(status).replace(/^\d+ ?/, "") || "HTTP response"
            : side.answer === "not recorded"
              ? "Response unavailable"
              : undefined;
    return (
        <div
            className={cn(
                "flex min-w-0 flex-col gap-1.5 px-4 py-3.5",
                highlight && isErr ? "bg-danger/[0.05]" : "bg-card-lv2/35",
            )}>
            <div className="flex items-center justify-between gap-2">
                <span className="text-text-secondary text-xs font-medium">
                    {label}
                </span>
                {attempts.length > 0 && (
                    <span className="text-text-tertiary text-[11px]">
                        {attempts.length === 1
                            ? "1 attempt"
                            : varied
                              ? `${attempts.length} attempts`
                              : `${attempts.length}× consistent`}
                    </span>
                )}
            </div>
            <div className="flex flex-wrap items-baseline gap-2">
                <strong
                    className={cn(
                        "font-mono text-2xl leading-none font-semibold tracking-tight",
                        isOk
                            ? "text-success"
                            : highlight && isErr
                              ? "text-danger"
                              : "text-text-primary",
                    )}>
                    {status ??
                        (side.answer === "not recorded" ? "—" : side.answer)}
                </strong>
                {statusText && (
                    <span className="text-text-secondary text-xs font-medium">
                        {statusText}
                    </span>
                )}
            </div>
            {varied && (
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    {attempts.map((round) => (
                        <span
                            key={round.stepId}
                            className={cn(
                                "rounded-md border px-1.5 py-0.5 font-mono text-[11px]",
                                round.lost
                                    ? "border-danger/35 bg-danger/10 text-danger"
                                    : "border-card-lv3/50 bg-card-lv2 text-text-secondary",
                            )}>
                            {round.status ?? round.answer}
                        </span>
                    ))}
                </div>
            )}
        </div>
    );
};

function richTextToPlain(sentences: ReturnType<typeof whatHappened>): string {
    return sentences.map(plainText).join(" ").trim();
}

function buildFixPrompt(
    finding: Finding,
    baseLabel: string,
    story: ReturnType<typeof whatHappened>,
): string {
    const lines: string[] = [
        `Fix the regression detected by Kodus Proof on \`${finding.route}\`.`,
        "",
        `Finding: ${findingHeadline(finding)}`,
    ];
    if (finding.purpose?.trim()) {
        lines.push(`Goal: ${finding.purpose.trim()}`);
    }
    const summary = richTextToPlain(story);
    if (summary) {
        lines.push(`What happened: ${summary}`);
    }
    lines.push(
        `Base (${baseLabel}): ${finding.base.answer}` +
            (finding.base.rounds.length
                ? ` (${finding.base.rounds.map((r) => r.status ?? r.answer).join(", ")})`
                : ""),
        `This PR: ${finding.pr.answer}` +
            (finding.pr.rounds.length
                ? ` (${finding.pr.rounds.map((r) => r.status ?? r.answer).join(", ")})`
                : ""),
    );
    const failedBrowserStep = finding.lanes?.pr.browser?.steps.find(
        (s) => !s.ok,
    );
    if (failedBrowserStep) {
        lines.push(
            `Failed browser step: ${failedBrowserStep.label}` +
                (failedBrowserStep.error
                    ? ` (${failedBrowserStep.error})`
                    : ""),
        );
    }
    const consoleErrors =
        finding.lanes?.pr.browser?.console.filter((c) => c.level === "error") ??
        [];
    if (consoleErrors.length) {
        lines.push(
            "Console errors on this PR:",
            ...consoleErrors.map((e) => `- ${e.text}`),
        );
    }
    if (finding.diffRef) {
        lines.push(
            `Changed code: ${finding.diffRef.file}${finding.diffRef.line ? `:${finding.diffRef.line}` : ""}`,
        );
    }
    lines.push(
        "",
        `Investigate why \`${finding.route}\` regressed compared to \`${baseLabel}\` and fix it without breaking the intent of this PR.`,
    );
    return lines.join("\n");
}

const CopyPromptButton = ({
    finding,
    baseLabel,
    story,
}: {
    finding: Finding;
    baseLabel: string;
    story: ReturnType<typeof whatHappened>;
}) => {
    const [copied, setCopied] = useState(false);
    const copy = async () => {
        try {
            await navigator.clipboard.writeText(
                buildFixPrompt(finding, baseLabel, story),
            );
            setCopied(true);
            window.setTimeout(() => setCopied(false), 2000);
        } catch {
            // Clipboard unavailable in restricted contexts.
        }
    };
    return (
        <Button
            size="xs"
            variant="helper"
            leftIcon={
                copied ? <CheckIcon className="text-success" /> : <CopyIcon />
            }
            onClick={copy}>
            {copied ? "Copied prompt" : "Copy prompt"}
        </Button>
    );
};

export const FindingCard = ({
    runId,
    finding,
    feedback,
    onVote,
    votePending,
    onMarkIntended,
    intentPending,
    pullRequestUrl,
    bootFailure,
    patchOf,
    focused = false,
}: {
    focused?: boolean;
    runId: string;
    finding: Finding;
    /** The PR on its platform, for the "Changed in" link (GitHub only). */
    pullRequestUrl?: string;
    /** Why this PR did not boot, for a boot regression's summary. */
    bootFailure?: BootFailureView;
    feedback?: FindingFeedback;
    onVote?: (value: FindingFeedbackValue | null) => void;
    votePending?: boolean;
    /** Absent when the viewer may not mark findings (write on Runs of this repository). */
    onMarkIntended?: (intended: boolean) => void;
    intentPending?: boolean;
    /** The PR's patch of a file, from what the Files view already loaded. */
    patchOf?: (file: string) => string | undefined;
}) => {
    const chip = chipOf(finding);
    const titleId = `finding-title-${finding.probeId}`;
    const linkedStep = useLinkedStep(finding.probeId);
    const baseLabel = finding.baseLabel ?? baseVersionLabel();
    // A regression is a state, so it earns the one stroke; new behavior the PR announced does not.
    const real = !finding.intended && !finding.matchesExpectation;
    const codeRef = codeRefOf(finding.diffRef, {
        url: pullRequestUrl,
        headSha: finding.pr.sha,
    });
    const [leadStory, ...restStory] = whatHappened(finding, {
        codeRef,
        bootFailure,
    });
    const story =
        restStory.length > 0 ? restStory : leadStory ? [leadStory] : [];
    const hasAttempts = [finding.base, finding.pr].some((side) =>
        side.rounds.some((round) => round.answer !== "not recorded"),
    );
    const hasTechnicalDetails =
        !focused ||
        hasAttempts ||
        !!finding.responseDiff ||
        !!finding.leafChanges ||
        !!finding.lanes ||
        !!finding.reviewHref ||
        !!finding.markedIntended ||
        finding.intended ||
        finding.matchesExpectation;
    const proof = findingProof(finding);
    const browserLanes =
        finding.lanes && hasBrowserEvidence(finding.lanes)
            ? finding.lanes
            : undefined;
    const hunk =
        finding.diffRef && patchOf
            ? hunkAround(patchOf(finding.diffRef.file), finding.diffRef.line)
            : undefined;
    return (
        <article
            id={findingAnchorId(finding.probeId)}
            aria-labelledby={titleId}
            className={cn(
                "bg-card-lv1 flex scroll-mt-24 flex-col overflow-hidden rounded-xl border",
                real ? "border-danger/35" : "border-card-lv3/60",
            )}>
            <header className="border-card-lv3/45 flex flex-col gap-2 border-b px-5 py-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                        <StatusChip tone={chip.tone}>{chip.label}</StatusChip>
                        {!finding.boot && (
                            <code className="border-card-lv3/50 bg-card-lv2 text-text-secondary rounded-md border px-2 py-0.5 font-mono text-xs">
                                {proof.request}
                            </code>
                        )}
                        {finding.via && (
                            <ViaNote
                                via={finding.via}
                                alsoVia={finding.alsoVia}
                            />
                        )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2.5">
                        {finding.reproducible && (
                            <ReproduceFinding
                                runId={runId}
                                probeId={finding.probeId}
                                entryPoint={finding.entryPoint}
                            />
                        )}
                        <CopyPromptButton
                            finding={finding}
                            baseLabel={baseLabel}
                            story={story}
                        />
                        {onVote && (
                            <PathFeedback
                                feedback={feedback}
                                onVote={onVote}
                                pending={votePending}
                                entryPoint={finding.entryPoint}
                            />
                        )}
                    </div>
                </div>
                <h3
                    id={titleId}
                    className="text-text-primary text-base font-semibold">
                    {findingHeadline(finding)}
                </h3>
                {finding.purpose?.trim() && (
                    <p className="text-text-secondary text-xs">
                        {finding.purpose.trim()}
                    </p>
                )}
            </header>

            <div className="flex flex-col gap-4 px-5 py-4">
                {finding.boot ? (
                    <p className="text-text-secondary text-sm">
                        {bootFailure?.side === "pr"
                            ? bootFailure.title
                            : "No request was sent: this PR never got ready."}
                    </p>
                ) : browserLanes ? (
                    <BrowserEvidence
                        key={`${finding.probeId}-${linkedStep ?? ""}`}
                        runId={runId}
                        lanes={browserLanes}
                        baseLabel={baseLabel}
                        focusStep={linkedStep}
                    />
                ) : (
                    <section
                        aria-label="Base and pull request comparison"
                        className="border-card-lv3/55 sm:divide-card-lv3/45 grid overflow-hidden rounded-xl border sm:grid-cols-2 sm:divide-x">
                        <ComparisonAnswer
                            side={finding.base}
                            label={`Base · ${baseLabel}`}
                            highlight={false}
                        />
                        <ComparisonAnswer
                            side={finding.pr}
                            label="This PR"
                            highlight={real}
                        />
                    </section>
                )}

                {finding.matchesExpectation && (
                    <p
                        role="note"
                        className="bg-card-lv2 text-text-secondary rounded-xl px-4 py-3 text-sm">
                        New behavior that matches what this PR says it does.
                        Kody expected{" "}
                        <code className="text-text-primary font-mono">
                            {finding.expected?.trim()}
                        </code>{" "}
                        and this PR answered it; {baseLabel} answered{" "}
                        <code className="text-text-primary font-mono">
                            {finding.base.answer}
                        </code>
                        . Confirm it is intended.
                    </p>
                )}
                {(() => {
                    const visibleStory = codeRef
                        ? story.filter(
                              (sentence) =>
                                  !plainText(sentence)
                                      .trim()
                                      .startsWith("Changed in "),
                          )
                        : story;
                    return visibleStory.length > 0 ? (
                        <p className="text-text-secondary text-sm leading-6">
                            {visibleStory.map((sentence, i) => (
                                <span key={i}>
                                    {i > 0 && " "}
                                    <RichTextView text={sentence} />
                                </span>
                            ))}
                        </p>
                    ) : null;
                })()}
                {leafSentence(finding) && (
                    <div className="flex flex-col gap-2">
                        <p className="text-text-secondary text-sm leading-6">
                            {leafSentence(finding)}
                        </p>
                        <ul className="bg-card-lv2 flex flex-col gap-1 rounded-xl p-4 font-mono text-xs">
                            {[
                                ...(finding.leafChanges?.undescribed ?? []).map(
                                    (l) => ({ l, described: false }),
                                ),
                                ...(finding.leafChanges?.described ?? []).map(
                                    (l) => ({ l, described: true }),
                                ),
                            ].map(({ l, described }) => (
                                <li
                                    key={`${described}-${l.path}`}
                                    className="break-all">
                                    <span className="text-text-primary">
                                        {l.path}
                                    </span>{" "}
                                    <span className="text-text-secondary">
                                        {l.base ?? "—"} → {l.pr ?? "—"}
                                    </span>{" "}
                                    <span className="text-text-tertiary font-sans">
                                        {described
                                            ? "described"
                                            : "not described"}
                                    </span>
                                </li>
                            ))}
                        </ul>
                    </div>
                )}

                {codeRef && <WhereChanged codeRef={codeRef} hunk={hunk} />}
            </div>

            {hasTechnicalDetails && (
                <details className="group/details border-card-lv3/45 border-t">
                    <summary className="hover:bg-card-lv2/30 focus-visible:bg-card-lv2/50 focus-visible:ring-primary-light/40 text-text-secondary flex cursor-pointer list-none items-center gap-2 px-5 py-3 text-xs font-medium transition-colors outline-none focus:outline-none focus-visible:ring-1 focus-visible:ring-inset [&::-webkit-details-marker]:hidden">
                        <ChevronRightIcon
                            aria-hidden
                            className="text-text-tertiary size-4 transition-transform group-open/details:rotate-90"
                        />
                        {focused
                            ? "Attempts and logs"
                            : "Attempts, diff and logs"}
                    </summary>
                    <div className="border-card-lv3/35 bg-background/35 flex flex-col gap-4 border-t px-5 py-4">
                        {!finding.boot && (
                            <>
                                <ResponseDiffTable
                                    diff={finding.responseDiff}
                                    baseLabel={finding.baseLabel}
                                />
                                <p className="text-text-tertiary text-xs">
                                    {finding.proof}. Check{" "}
                                    <span className="font-mono">
                                        {finding.probeId}
                                    </span>
                                    {finding.expected && (
                                        <> · expected {finding.expected}</>
                                    )}
                                </p>
                                {(!focused || hasAttempts) && (
                                    <FindingEvidence
                                        runId={runId}
                                        finding={finding}
                                        highlight={real}
                                        showBrowser={!browserLanes}
                                    />
                                )}
                                {finding.lanes &&
                                    hasLaneEvents(finding.lanes) && (
                                        <ReplayLanesView
                                            runId={runId}
                                            lanes={finding.lanes}
                                            route={finding.route}
                                            baseLabel={finding.baseLabel}
                                        />
                                    )}
                            </>
                        )}
                        {finding.destabilizes && !finding.boot && (
                            <p className="text-text-secondary text-sm">
                                The machine itself fails on this PR and stays up
                                on {baseLabel}.
                            </p>
                        )}
                        {finding.intended && (
                            <IntendedNote
                                finding={finding}
                                pullRequestUrl={pullRequestUrl}
                            />
                        )}
                        {!finding.intended && finding.markedIntended && (
                            <p
                                className="text-text-secondary text-sm"
                                role="note">
                                {finding.markedIntended.mine
                                    ? "You"
                                    : "A teammate"}{" "}
                                marked this as intended. Kody keeps it to learn
                                from.
                            </p>
                        )}
                        {finding.reviewHref && (
                            <Link
                                href={finding.reviewHref}
                                className="text-primary-light inline-flex min-h-8 items-center text-sm underline-offset-2 hover:underline">
                                Kody&apos;s review comment
                            </Link>
                        )}
                    </div>
                </details>
            )}
        </article>
    );
};

/** The Findings section body: the first finding open, the others one row each; or the empty state. */
export const RunFindingsView = ({
    runId,
    findings,
    live,
    feedback,
    onVote,
    votePendingFor,
    onMarkIntended,
    intentPendingFor,
    baseLabel: recordedBaseLabel,
    compared = true,
    newEndpoints = 0,
    missing = false,
    pullRequestUrl,
    bootFailure,
    patchOf,
    focused = false,
}: {
    focused?: boolean;
    runId: string;
    patchOf?: (file: string) => string | undefined;
    findings: Finding[];
    baseLabel?: string;
    pullRequestUrl?: string;
    bootFailure?: BootFailureView;
    live?: boolean;
    /** Main and this PR answered on at least one path; false when nothing was compared. */
    compared?: boolean;
    /** Paths that are routes this PR adds (main has none): they differ by design, so "answered the same" is not said of them. */
    newEndpoints?: number;
    /** The verdict counted findings this Run's record does not carry. */
    missing?: boolean;
    feedback?: Record<string, FindingFeedback>;
    onVote?: (probeId: string, value: FindingFeedbackValue | null) => void;
    votePendingFor?: string;
    onMarkIntended?: (probeId: string, intended: boolean) => void;
    intentPendingFor?: string;
}) => {
    const baseLabel =
        recordedBaseLabel ?? findings[0]?.baseLabel ?? baseVersionLabel();
    if (findings.length === 0) {
        const state = missing
            ? {
                  tone: "warning" as const,
                  title: "Regression recorded — details unavailable",
                  body: "The check counted a regression, but the request and answers are not in this Run's record. Check Kody's PR comment.",
              }
            : live
              ? {
                    tone: "live" as const,
                    title: "Running Proof checks…",
                    body: `Findings appear here as soon as ${baseLabel} and this PR answer differently.`,
                }
              : compared
                ? {
                      tone: "ok" as const,
                      title: "No regressions found",
                      body:
                          newEndpoints > 0
                              ? `Matched ${baseLabel} on every shared path (${newEndpoints} new ${newEndpoints === 1 ? "route" : "routes"} added by this PR).`
                              : `Matched ${baseLabel} on every tested path.`,
                  }
                : {
                      tone: "warning" as const,
                      title: "Could not compare base and PR",
                      body: `No shared path answered on both ${baseLabel} and this PR. See the breakdown below.`,
                  };
        return (
            <div
                className={cn(
                    "bg-card-lv1 flex items-start gap-3 rounded-xl border px-4 py-3.5",
                    state.tone === "ok"
                        ? "border-success/30"
                        : state.tone === "warning"
                          ? "border-warning/30"
                          : "border-card-lv3/60",
                )}>
                {state.tone === "ok" ? (
                    <CheckCircle2Icon
                        aria-hidden
                        className="text-success mt-0.5 size-4 shrink-0"
                    />
                ) : state.tone === "warning" ? (
                    <AlertTriangleIcon
                        aria-hidden
                        className="text-warning mt-0.5 size-4 shrink-0"
                    />
                ) : (
                    <span
                        aria-hidden
                        className="bg-primary-light mt-1.5 size-2 shrink-0 animate-pulse rounded-full"
                    />
                )}
                <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-text-primary text-sm font-semibold">
                        {state.title}
                    </span>
                    <span className="text-text-secondary text-xs">
                        {state.body}
                    </span>
                </div>
            </div>
        );
    }
    return (
        <div className="flex flex-col gap-4">
            {findings.map((f) => (
                <FindingCard
                    key={`${f.probeId}::${f.entryPoint}`}
                    runId={runId}
                    finding={f}
                    patchOf={patchOf}
                    focused={focused}
                    pullRequestUrl={pullRequestUrl}
                    bootFailure={bootFailure}
                    feedback={feedback?.[f.probeId]}
                    onVote={onVote && ((value) => onVote(f.probeId, value))}
                    votePending={votePendingFor === f.probeId}
                    onMarkIntended={
                        onMarkIntended &&
                        ((intended) => onMarkIntended(f.probeId, intended))
                    }
                    intentPending={intentPendingFor === f.probeId}
                />
            ))}
        </div>
    );
};
