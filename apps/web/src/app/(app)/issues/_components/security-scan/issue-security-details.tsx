"use client";

import { Fragment, type ReactNode } from "react";
import { Button } from "@components/ui/button";
import {
    Collapsible,
    CollapsibleContent,
    CollapsibleIndicator,
    CollapsibleTrigger,
} from "@components/ui/collapsible";
import { Link } from "@components/ui/link";
import { SyntaxHighlight } from "@components/ui/syntax-highlight";
import type {
    IssueFixCheck,
    IssueItem,
    IssueReaderCheck,
} from "@services/issues/types";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";

import { useIssueStatusChange } from "../status-select";
import {
    cweUrl,
    FIX_CHECK_RULE,
    fixCheckSummary,
    formatOwner,
    formatSymbolLines,
    issueReadiness,
    OLD_CLOSURE_NOTE,
    OWNER_ORIGIN_NOTE,
    READER_CHECK_LABEL,
    readerCheckSummary,
    readerKindLabel,
    readerLink,
    reproductionStatus,
    VULNERABILITY_CLASS_TECHNICAL,
} from "./format";
import { PanelDetail, PlaceList } from "./panel";

const linkClassName =
    "text-text-secondary link-hover:text-primary-light link-focused:text-primary-light underline";

const toneClassName = {
    danger: "text-danger",
    warning: "text-warning",
    neutral: "text-text-secondary",
} as const;

/** Pull requests that may fix it, or did: links under the title. */
export const IssueFixLinks = ({
    security,
}: {
    security: IssueItem["security"];
}) => (
    <>
        {security?.candidateFixes?.map((pr) => (
            <a
                className={linkClassName}
                target="_blank"
                rel="noreferrer"
                key={pr.number}
                href={pr.url}>
                Possible fix · PR #{pr.number}
            </a>
        ))}
        {security?.verifiedFixes?.map((pr) => (
            <a
                className={linkClassName}
                target="_blank"
                rel="noreferrer"
                key={pr.sha}
                href={pr.url}>
                Fix verified in PR #{pr.number} · {pr.sha.slice(0, 7)}
            </a>
        ))}
    </>
);

/** The technical names: class, CWE, function, and who said who owns it. */
export const IssueSecurityFacts = ({
    issue,
}: {
    issue: Pick<IssueItem, "security" | "owner">;
}) => {
    const { security, owner } = issue;
    const cwe = security?.cwe;
    const cweLink = cwe ? cweUrl(cwe) : undefined;
    const technical = security?.vulnerabilityClass
        ? VULNERABILITY_CLASS_TECHNICAL[security.vulnerabilityClass]
        : undefined;
    const symbol = security ? formatSymbolLines(security) : undefined;
    const ownerNote = owner?.origin
        ? OWNER_ORIGIN_NOTE[owner.origin]
        : undefined;
    const rows: [string, ReactNode][] = [];
    if (technical || cwe)
        rows.push([
            "Kind",
            <>
                {technical}
                {technical && cwe && " · "}
                {cwe &&
                    (cweLink ? (
                        <Link
                            target="_blank"
                            href={cweLink}
                            className={linkClassName}>
                            {cwe}
                        </Link>
                    ) : (
                        cwe
                    ))}
            </>,
        ]);
    if (symbol) rows.push(["Function", <code key="symbol">{symbol}</code>]);
    if (owner)
        rows.push([
            "Owner",
            <>
                {formatOwner(owner)}
                {ownerNote && ` (${ownerNote})`}
            </>,
        ]);
    if (!rows.length) return null;

    return (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5">
            {rows.map(([name, value]) => (
                <Fragment key={name}>
                    <dt className="text-text-tertiary">{name}</dt>
                    <dd>{value}</dd>
                </Fragment>
            ))}
        </dl>
    );
};

/**
 * What backs a finding, in closed sections: the way in, the other places,
 * who else reads the code, the test and the fix checks. Each names in a few
 * words what it holds, so the panel is read without opening any.
 */
export const IssueSecurityEvidence = ({
    issue,
    issueId,
}: {
    issue: Pick<IssueItem, "security" | "language"> &
        Partial<
            Pick<IssueItem, "fileLink" | "status" | "repository" | "severity">
        >;
    /** Set where the issue can be reopened. */
    issueId?: string;
}) => {
    const evidence = issue.security?.evidence;
    const readerCheck = evidence?.readerCheck;
    const attackPath = evidence?.attackPath ?? [];
    const reproduction = evidence?.reproduction;
    // A blocked finding shows no text of its own report: where, not what.
    const blocked = issueReadiness(issue).tier === "blocked";
    const foothold = blocked ? undefined : evidence?.foothold?.trim();
    const occurrences = issue.security?.occurrences ?? [];
    const fixChecks = issue.security?.fixChecks ?? [];
    const closedWithoutEvidence =
        issue.status === "resolved" &&
        issue.security?.verifiedFixes?.at(-1) !== undefined &&
        !issue.security.verifiedFixes.at(-1)?.evidence;
    const status = reproduction ? reproductionStatus(reproduction) : undefined;
    const plural = (n: number, one: string) =>
        `${n} ${one}${n === 1 ? "" : "s"}`;

    return (
        <>
            {(attackPath.length > 0 || foothold) && (
                <PanelDetail
                    title="How the attack works"
                    summary={
                        attackPath.length
                            ? plural(attackPath.length, "step")
                            : undefined
                    }>
                    {foothold && (
                        <p data-testid="finding-foothold">
                            An attacker needs: {foothold}
                        </p>
                    )}
                    <ol className="list-outside list-decimal space-y-2 pl-5">
                        {attackPath.map((step, i) => (
                            <li key={`${step.file}:${step.line}:${i}`}>
                                <code
                                    className="text-text-primary"
                                    title={
                                        step.located === "near"
                                            ? "The code this note describes is in the same function, a few lines from this line."
                                            : undefined
                                    }>
                                    {step.file}:{step.line}
                                </code>
                                {step.located === "unlocated" && (
                                    <span className="text-text-tertiary ml-1 text-xs">
                                        (approximate line)
                                    </span>
                                )}
                                {step.note && !blocked && (
                                    <span className="block">{step.note}</span>
                                )}
                            </li>
                        ))}
                    </ol>
                </PanelDetail>
            )}

            {occurrences.length > 0 && (
                <PanelDetail
                    title="Also in"
                    summary={plural(occurrences.length, "place")}>
                    <PlaceList
                        places={occurrences.map((place) => (
                            <Fragment key={place.fingerprint}>
                                <code className="text-text-primary">
                                    {place.filePath}:{place.startLine}
                                    {place.endLine !== place.startLine &&
                                        `-${place.endLine}`}
                                </code>
                                {place.severity &&
                                    place.severity.toLowerCase() !==
                                        issue.severity?.toLowerCase() && (
                                        <span className="ml-2 text-xs">
                                            This place alone:{" "}
                                            {place.severity
                                                .charAt(0)
                                                .toUpperCase() +
                                                place.severity.slice(1)}
                                        </span>
                                    )}
                                {place.title && !blocked && (
                                    <span className="block">{place.title}</span>
                                )}
                            </Fragment>
                        ))}
                    />
                </PanelDetail>
            )}

            {readerCheck && (
                <PanelDetail
                    title="Other code the fix may affect"
                    summary={readersSummary(readerCheck)}>
                    <ReaderCheckBlock
                        check={readerCheck}
                        fileLink={issue.fileLink}
                    />
                </PanelDetail>
            )}

            {reproduction && status && (
                <PanelDetail title="Test" summary={status.label}>
                    <p className={toneClassName[status.tone]}>{status.label}</p>

                    {reproduction.command && (
                        <SyntaxHighlight language="bash" wrap={false}>
                            {reproduction.command}
                        </SyntaxHighlight>
                    )}

                    {reproduction.content && (
                        <CodeCollapsible
                            title="Test file"
                            subtitle={reproduction.path}
                            language={issue.language}>
                            {reproduction.content}
                        </CodeCollapsible>
                    )}

                    {/* The output of a run that did not reproduce is the
                        sandbox's limits, not the finding's: not shown. */}
                    {reproduction.reproduced && reproduction.output && (
                        <CodeCollapsible title="Output" language="text">
                            {reproduction.output}
                        </CodeCollapsible>
                    )}
                </PanelDetail>
            )}

            {(fixChecks.length > 0 || closedWithoutEvidence) && (
                <PanelDetail
                    title="Fix check"
                    summary={
                        fixChecks.length
                            ? plural(fixChecks.length, "check")
                            : undefined
                    }>
                    <FixCheckBlock
                        checks={fixChecks}
                        oldClosure={closedWithoutEvidence}
                        reopen={
                            issue.status === "resolved" &&
                            issueId &&
                            issue.repository
                                ? { issueId, repoId: issue.repository.id }
                                : undefined
                        }
                    />
                </PanelDetail>
            )}
        </>
    );
};

/** In few words, what is known of the code that reads what the fix changes. */
function readersSummary(check: IssueReaderCheck) {
    const { stale, unchecked, breaks, empty } = readerCheckSummary(check, "");
    if (stale) return "out of date";
    if (breaks) return "the smallest fix breaks one";
    if (unchecked === "nothing-to-search") return "not checked";
    if (empty) return "none found by name";
    return `${check.readers.length} ${check.readers.length === 1 ? "place" : "places"}`;
}

const FixCheckBlock = ({
    checks,
    oldClosure,
    reopen,
}: {
    checks: IssueFixCheck[];
    oldClosure: boolean;
    reopen?: { issueId: string; repoId: string };
}) => (
    <div className="flex flex-col gap-3 text-sm">
        {[...checks].reverse().map((check) => {
            const summary = fixCheckSummary(check);
            return (
                <div
                    key={`${check.number}:${check.sha}`}
                    className="flex flex-col gap-1">
                    <p className="text-text-primary font-medium">
                        {summary.heading}
                    </p>
                    {summary.lines.map((line) => (
                        <p key={line} className="text-text-secondary">
                            {line}
                        </p>
                    ))}
                    {summary.footer && (
                        <p className="text-text-tertiary">{summary.footer}</p>
                    )}
                </div>
            );
        })}

        {oldClosure && (
            <p className="text-text-secondary">{OLD_CLOSURE_NOTE}</p>
        )}

        <p className="text-text-tertiary">{FIX_CHECK_RULE}</p>

        {reopen && <ReopenButton {...reopen} />}
    </div>
);

const ReopenButton = ({
    issueId,
    repoId,
}: {
    issueId: string;
    repoId: string;
}) => {
    const canEdit = usePermission(Action.Update, ResourceType.Issues, repoId);
    const [reopen, { loading }] = useIssueStatusChange(issueId);
    if (!canEdit) return null;

    return (
        <div className="flex flex-col items-start gap-2">
            <p className="text-text-tertiary">
                Reopen this issue if this closure is wrong. The check stays in
                the history.
            </p>
            <Button
                size="xs"
                variant="helper"
                loading={loading}
                onClick={() => reopen("open")}>
                Reopen
            </Button>
        </div>
    );
};

const ReaderCheckBlock = ({
    check,
    fileLink,
}: {
    check: IssueReaderCheck;
    fileLink?: { label: string; url: string };
}) => {
    const summary = readerCheckSummary(check, fileLink?.label ?? "");
    if (summary.stale) {
        return (
            <p className="text-text-secondary text-sm">
                {summary.heading}: a file it read has changed since, so its
                result is hidden.
            </p>
        );
    }

    if (summary.unchecked === "nothing-to-search") {
        return (
            <p
                className="text-text-secondary text-sm"
                data-testid="readers-unchecked">
                Kodus did not check what other code uses the part this fix
                changes: it found no name in the code to search for. Before you
                change a value, its format or its name, look for the code that
                reads it.
            </p>
        );
    }

    return (
        <div className="flex flex-col gap-3 text-sm">
            {summary.unchecked === "found" && (
                <p
                    className="text-text-secondary"
                    data-testid="readers-unchecked">
                    Kodus found other code that uses what this fix changes, but
                    cannot tell whether the fix breaks it. Open each place below
                    before you change the value, its format or its name, and
                    update it too if it relies on the old one.
                </p>
            )}

            {summary.unchecked === "none-found" && (
                <p
                    className="text-text-secondary"
                    data-testid="readers-unchecked">
                    No other code found that uses this by name, and Kodus cannot
                    tell whether the fix breaks anything. The search misses code
                    that builds the name while it runs, so check who reads it
                    before you change its value, format or name.
                </p>
            )}

            {summary.breaks && (
                <div className="text-warning flex flex-col gap-1">
                    <p>
                        Touches:{" "}
                        {summary.breaks.touches.map((t, i) => (
                            <span key={`${t.file}:${t.line}`}>
                                {i > 0 && ", "}
                                <code className="break-all">
                                    {t.file}:{t.line}
                                </code>
                            </span>
                        ))}
                    </p>
                    <p>
                        The smallest fix in the text below would break this
                        reader: a page script reads the cookie. Use the larger
                        option the fix text describes, and change{" "}
                        {summary.breaks.files.join(", ")}.
                    </p>
                </div>
            )}

            <Collapsible>
                <CollapsibleTrigger asChild>
                    <button
                        type="button"
                        className="text-text-secondary hover:text-text-primary flex w-full items-center gap-2 text-left text-sm">
                        <span className="text-text-primary font-medium">
                            {summary.heading}
                        </span>
                        <CollapsibleIndicator className="ml-auto" />
                    </button>
                </CollapsibleTrigger>

                <CollapsibleContent className="flex flex-col gap-2 pt-3 pb-0">
                    <p className="text-text-tertiary">{READER_CHECK_LABEL}</p>

                    {summary.empty ? (
                        !summary.unchecked && (
                            <p className="text-text-secondary">
                                No readers found by literal search.
                            </p>
                        )
                    ) : (
                        <ul className="text-text-secondary list-outside list-disc space-y-1 pl-5">
                            {check.readers.map((reader) => {
                                const href = readerLink(fileLink, reader);
                                const place = `${reader.file}:${reader.line}`;
                                return (
                                    <li key={place}>
                                        {href ? (
                                            <a
                                                className={linkClassName}
                                                href={href}
                                                target="_blank"
                                                rel="noreferrer">
                                                <code className="break-all">
                                                    {place}
                                                </code>
                                            </a>
                                        ) : (
                                            <code className="text-text-primary break-all">
                                                {place}
                                            </code>
                                        )}{" "}
                                        <span className="text-text-tertiary">
                                            {readerKindLabel(reader.kind)}
                                        </span>
                                    </li>
                                );
                            })}
                        </ul>
                    )}

                    {summary.more && (
                        <p className="text-text-tertiary">{summary.more}</p>
                    )}

                    {summary.judgedClear && (
                        <p className="text-text-tertiary">
                            Hiding this cookie from page scripts (httpOnly)
                            breaks none of the places found. Anything else the
                            fix changes was not checked.
                        </p>
                    )}

                    <p className="text-text-tertiary">
                        Searched for: {check.searchedLiterals.join(", ")}. It
                        finds names spelled out in the code, not ones built at
                        run time.
                    </p>
                </CollapsibleContent>
            </Collapsible>
        </div>
    );
};

const CodeCollapsible = ({
    title,
    subtitle,
    language,
    children,
}: {
    title: string;
    subtitle?: string;
    language: string;
    children: string;
}) => (
    <Collapsible>
        <CollapsibleTrigger asChild>
            <button
                type="button"
                className="text-text-secondary hover:text-text-primary flex w-full items-center gap-2 text-left text-sm">
                <span className="text-text-primary font-medium">{title}</span>
                {subtitle && (
                    <code className="truncate text-xs">{subtitle}</code>
                )}
                <CollapsibleIndicator className="ml-auto" />
            </button>
        </CollapsibleTrigger>

        <CollapsibleContent className="pt-3 pb-0">
            <SyntaxHighlight language={language} wrap={false}>
                {children}
            </SyntaxHighlight>
        </CollapsibleContent>
    </Collapsible>
);
