"use client";

import {
    Collapsible,
    CollapsibleContent,
    CollapsibleIndicator,
    CollapsibleTrigger,
} from "@components/ui/collapsible";
import { Heading } from "@components/ui/heading";
import { Link } from "@components/ui/link";
import { SyntaxHighlight } from "@components/ui/syntax-highlight";
import type { IssueItem } from "@services/issues/types";
import {
    BracesIcon,
    FlaskConicalIcon,
    ShieldCheckIcon,
    ShieldIcon,
    UserIcon,
} from "lucide-react";
import { cn } from "src/core/utils/components";

import {
    cweUrl,
    findingProof,
    formatOwner,
    formatSymbolLines,
    OWNER_ORIGIN_NOTE,
    reproductionStatus,
    VULNERABILITY_CLASS_LABEL,
} from "./format";

const linkClassName =
    "text-text-secondary link-hover:text-primary-light link-focused:text-primary-light underline";

const toneClassName = {
    danger: "text-danger",
    warning: "text-warning",
    neutral: "text-text-secondary",
} as const;

/** Rows for the issue sheet's link block: CWE and class, function, owner. */
export const IssueSecurityFacts = ({
    issue,
}: {
    issue: Pick<IssueItem, "security" | "owner">;
}) => {
    const { security, owner } = issue;
    const cwe = security?.cwe;
    const cweLink = cwe ? cweUrl(cwe) : undefined;
    const vulnerabilityClass = security?.vulnerabilityClass
        ? VULNERABILITY_CLASS_LABEL[security.vulnerabilityClass]
        : undefined;
    const symbol = security ? formatSymbolLines(security) : undefined;
    const ownerNote = owner?.origin
        ? OWNER_ORIGIN_NOTE[owner.origin]
        : undefined;

    return (
        <>
            {security?.candidateFixes?.map((pr) => (
                <a
                    className="text-primary-light underline"
                    target="_blank"
                    rel="noreferrer"
                    key={pr.number}
                    href={pr.url}>
                    Possible fix · PR #{pr.number}
                </a>
            ))}
            {security?.verifiedFixes?.map((pr) => (
                <a
                    className="text-primary-light underline"
                    target="_blank"
                    rel="noreferrer"
                    key={pr.sha}
                    href={pr.url}>
                    Fix verified in PR #{pr.number} · {pr.sha.slice(0, 7)}
                </a>
            ))}
            {(cwe || vulnerabilityClass) && (
                <div className="flex gap-3">
                    <ShieldIcon className="text-secondary-light size-4.5 shrink-0" />
                    <span className="text-text-secondary">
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
                        {cwe && vulnerabilityClass && " · "}
                        {vulnerabilityClass}
                    </span>
                </div>
            )}

            {symbol && (
                <div className="flex gap-3">
                    <BracesIcon className="text-secondary-light size-4.5 shrink-0" />
                    <code className="text-text-secondary">{symbol}</code>
                </div>
            )}

            {owner && (
                <div className="flex gap-3">
                    <UserIcon className="text-secondary-light size-4.5 shrink-0" />
                    <span className="text-text-secondary">
                        {formatOwner(owner)}
                        {ownerNote && (
                            <span className="text-text-tertiary">
                                {" "}
                                ({ownerNote})
                            </span>
                        )}
                    </span>
                </div>
            )}
        </>
    );
};

/** Attack path and reproduction, above the description. */
export const IssueSecurityEvidence = ({
    issue,
}: {
    issue: Pick<IssueItem, "security" | "language">;
}) => {
    const evidence = issue.security?.evidence;
    const attackPath = evidence?.attackPath ?? [];
    const reproduction = evidence?.reproduction;
    const assumption = evidence?.assumption?.trim();
    const occurrences = issue.security?.occurrences ?? [];
    const duplicateOf = issue.security?.duplicateOf;
    const proof = findingProof(evidence);

    if (
        !proof &&
        attackPath.length === 0 &&
        !reproduction &&
        !assumption &&
        occurrences.length === 0 &&
        !duplicateOf
    )
        return null;

    const status = reproduction ? reproductionStatus(reproduction) : undefined;

    return (
        <div className="mt-10 flex flex-col gap-10 px-6">
            {proof && (
                <p
                    className={cn(
                        "flex items-center gap-2 text-sm",
                        toneClassName[proof.tone],
                    )}>
                    <ShieldCheckIcon className="size-4 shrink-0" />
                    {proof.label}
                </p>
            )}

            {duplicateOf && (
                <p className="text-text-secondary text-sm">
                    Folded into another issue with the same root cause: fix that
                    one.
                </p>
            )}

            {occurrences.length > 0 && (
                <div>
                    <Heading variant="h3" className="mb-2">
                        Also at ({occurrences.length})
                    </Heading>

                    <ul className="text-text-secondary list-outside list-disc space-y-2 pl-5 text-sm">
                        {occurrences.map((place) => (
                            <li key={place.fingerprint}>
                                <code className="text-text-primary break-all">
                                    {place.filePath}:{place.startLine}
                                    {place.endLine !== place.startLine &&
                                        `-${place.endLine}`}
                                </code>
                                {place.title && <> — {place.title}</>}
                            </li>
                        ))}
                    </ul>
                </div>
            )}

            {assumption && (
                <div className="flex flex-col gap-2 text-sm">
                    <Heading variant="h3">Depends on</Heading>
                    <p className="text-text-secondary">{assumption}</p>
                </div>
            )}

            {attackPath.length > 0 && (
                <div>
                    <Heading variant="h3" className="mb-2">
                        Attack path
                    </Heading>

                    <ol className="text-text-secondary list-outside list-decimal space-y-2 pl-5 text-sm">
                        {attackPath.map((step, i) => (
                            <li key={`${step.file}:${step.line}:${i}`}>
                                <code className="text-text-primary break-all">
                                    {step.file}:{step.line}
                                </code>
                                {step.note && <> — {step.note}</>}
                            </li>
                        ))}
                    </ol>
                </div>
            )}

            {reproduction && status && (
                <div className="flex flex-col gap-3 text-sm">
                    <Heading variant="h3">Reproduction</Heading>

                    <p
                        className={cn(
                            "flex items-center gap-2",
                            toneClassName[status.tone],
                        )}>
                        <FlaskConicalIcon className="size-4 shrink-0" />
                        {status.label}
                    </p>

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
                </div>
            )}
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
