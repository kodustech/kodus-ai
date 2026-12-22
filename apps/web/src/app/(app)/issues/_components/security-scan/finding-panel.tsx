"use client";

import { Link } from "@components/ui/link";
import { Markdown } from "@components/ui/markdown";
import {
    findingFixText,
    findingImpact,
    splitFindingDescription,
} from "@libs/security-scan/domain/fix-queue";
import type { IssueItem } from "@services/issues/types";
import {
    confidenceText,
    findingConfidence,
} from "@services/security-scans/confidence";
import {
    categoryLabel,
    issueHistory,
    whoOf,
} from "@services/security-scans/decisions";

import { DecisionHistory } from "../../../deep-scan/_components/decision-history";
import { CopyFixPromptButton } from "../copy-fix-prompt-button";
import { FindingFeedback } from "../finding-feedback";
import { SeverityLevelSelect } from "../severity-level-select";
import { StatusSelect } from "../status-select";
import {
    findingProof,
    formatOwner,
    issuePlace,
    issueReadiness,
    readerCheckSummary,
    VULNERABILITY_CLASS_LABEL,
} from "./format";
import {
    IssueFixLinks,
    IssueSecurityEvidence,
    IssueSecurityFacts,
} from "./issue-security-details";
import {
    LongText,
    PanelBlock,
    PanelCheck,
    PanelDetail,
    PanelDetails,
    SecurityPanel,
    type PanelNavigation,
} from "./panel";

const linkClassName =
    "text-text-secondary link-hover:text-text-primary underline";

/**
 * A deep scan finding, for a developer who is no security specialist: what
 * can happen and when, and how to fix it. The evidence and the
 * technical names are there, closed. A blocked finding shows only its open
 * question; a fix that cannot be undone shows only when proven.
 */
export function FindingPanel({
    issue,
    issueId,
    onClose,
    ...navigation
}: PanelNavigation & {
    issue: IssueItem;
    issueId: string;
    onClose: () => void;
}) {
    const readiness = issueReadiness(issue);
    const place = issuePlace(issue);
    const { security } = issue;
    const evidence = security?.evidence;
    const blocked = readiness.tier === "blocked";
    const { text, fix } = splitFindingDescription(issue.description);
    // The scan's own short text; findings from before it have none.
    const summary = blocked ? undefined : evidence?.summary;
    const impact =
        summary?.impact ??
        findingImpact(issue.description, readiness) ??
        (security?.vulnerabilityClass && !blocked
            ? VULNERABILITY_CLASS_LABEL[security.vulnerabilityClass]
            : undefined);
    const safeFix =
        fix && !blocked ? findingFixText(fix, readiness, place) : undefined;
    // A short fix that orders what cannot be undone, on a finding not proven,
    // gives way to the guarded text.
    const shortFix =
        summary?.fix &&
        findingFixText(summary.fix, readiness, place) === summary.fix
            ? summary.fix
            : undefined;
    const readers = evidence?.readerCheck
        ? readerCheckSummary(evidence.readerCheck, issue.fileLink.label)
        : undefined;
    const proof = findingProof(evidence);
    const dismissal =
        issue.status === "dismissed" ? security?.dismissal : undefined;
    const open = issue.status === "open";
    // What it depends on is a statement: nobody has to answer it here.
    const assumption =
        readiness.tier === "assumes"
            ? evidence?.assumption?.trim() || readiness.assumption
            : undefined;
    const notInCode = "The scan can’t see that from the code.";

    return (
        <SecurityPanel
            {...navigation}
            onClose={onClose}
            title={readiness.question ?? issue.title}
            actions={
                <>
                    {open && (
                        <FindingFeedback
                            issueId={issueId}
                            repoId={issue.repository.id}
                            agreement={security?.agreement}
                        />
                    )}
                    <CopyFixPromptButton
                        ids={[issueId]}
                        size="sm"
                        variant="primary"
                    />
                </>
            }
            meta={
                <>
                    <SeverityLevelSelect
                        issueId={issueId}
                        severity={issue.severity}
                        repoId={issue.repository.id}
                    />
                    <StatusSelect
                        issueId={issueId}
                        status={issue.status}
                        repoId={issue.repository.id}
                        source={issue.source}
                    />
                    <span>
                        {confidenceText(findingConfidence(readiness))} · found{" "}
                        {issue.age}
                    </span>
                </>
            }
            place={
                <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                    <Link
                        href={issue.fileLink.url}
                        target="_blank"
                        className={linkClassName}>
                        <code>
                            {issue.fileLink.label}
                            {security?.startLine
                                ? `:${security.startLine}`
                                : ""}
                        </code>
                    </Link>
                    {issue.owner && (
                        <span>· Owner {formatOwner(issue.owner)}</span>
                    )}
                    <IssueFixLinks security={security} />
                </span>
            }>
            {dismissal && (
                <PanelCheck
                    title={`Dismissed: ${(categoryLabel(dismissal.category) ?? "").toLowerCase()}`}>
                    {dismissal.reason && <p>{dismissal.reason}</p>}
                    <p className="text-text-tertiary text-xs">
                        {[
                            whoOf(dismissal.by),
                            dismissal.at.slice(0, 10),
                            dismissal.until &&
                                `it reopens on ${dismissal.until.slice(0, 10)}`,
                        ]
                            .filter(Boolean)
                            .join(" · ")}
                    </p>
                </PanelCheck>
            )}

            {security?.duplicateOf && (
                <p className="text-text-secondary">
                    Folded into another issue with the same root cause: fix that
                    one.
                </p>
            )}

            {(impact || assumption) && (
                <PanelBlock title="What can happen">
                    {impact && <p data-testid="finding-impact">{impact}</p>}
                    {assumption &&
                        (summary?.condition ? (
                            <LongText
                                short={`${summary.condition} ${notInCode}`}
                                text={assumption}
                            />
                        ) : (
                            <LongText
                                text={`Only if this is true: ${assumption.replace(/[.\s]*$/, ".")} ${notInCode}`}
                            />
                        ))}
                </PanelBlock>
            )}

            {readiness.tier === "recheck" && (
                <PanelCheck title="Check that it is still there">
                    {readiness.recheck}
                </PanelCheck>
            )}

            {blocked && (
                <PanelCheck title="The scan could not confirm this">
                    <p data-testid="finding-open-question">
                        It found no evidence yet, so its report is not shown.
                        Read the code at this place first.
                    </p>
                </PanelCheck>
            )}

            {safeFix && (
                <PanelBlock title="How to fix">
                    <LongText short={shortFix} text={safeFix} />
                    {/* A warning that changes the fix is never left closed. */}
                    {readers?.breaks && !readers.stale && (
                        <p className="text-warning">
                            The smallest fix breaks code that reads this cookie:{" "}
                            {readers.breaks.files.join(", ")}. Change it too.
                        </p>
                    )}
                </PanelBlock>
            )}

            <PanelDetails>
                <IssueSecurityEvidence issue={issue} issueId={issueId} />
                <PanelDetail
                    title="Technical details"
                    summary={[security?.cwe, "full report and history"]
                        .filter(Boolean)
                        .join(" · ")}>
                    <IssueSecurityFacts issue={issue} />
                    {proof && <p>{proof.label}</p>}
                    <p>
                        <Link
                            target="_blank"
                            href={issue.repositoryLink.url}
                            className={linkClassName}>
                            {issue.gitOrganizationName}/
                            {issue.repositoryLink.label}
                        </Link>
                    </p>
                    {!blocked && (
                        <Markdown className="text-text-secondary">
                            {text.replace(/\s*\*\*Fix\*\*\n$/, "")}
                        </Markdown>
                    )}
                    <DecisionHistory
                        queryKey={["issue-decisions", issueId]}
                        load={() => issueHistory(issueId)}
                    />
                </PanelDetail>
            </PanelDetails>
        </SecurityPanel>
    );
}
