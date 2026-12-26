"use client";

import { useState } from "react";
import { IssueSeverityLevelBadge } from "@components/system/issue-severity-level-badge";
import { Button } from "@components/ui/button";
import { Link } from "@components/ui/link";
import { SyntaxHighlight } from "@components/ui/syntax-highlight";
import { toast } from "@components/ui/toaster/use-toast";
import { standardUrl } from "@libs/security-scan/domain/repository-checks";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { useAcceptedRisks } from "@services/security-scans/accepted-risks";
import {
    confidenceOf,
    confidenceText,
} from "@services/security-scans/confidence";
import { queueItemPrompt } from "@services/security-scans/queue-prompt";
import { formatDistanceToNowStrict } from "date-fns";
import { CheckIcon, CopyIcon } from "lucide-react";
import { ClipboardHelpers } from "src/core/utils/clipboard";

import { DismissFindingDialog } from "../../issues/_components/dismiss-finding-dialog";
import {
    LongText,
    PanelBlock,
    PanelCheck,
    PanelDetail,
    PanelDetails,
    PlaceList,
    SecurityPanel,
    type PanelNavigation,
} from "../../issues/_components/security-scan/panel";
import { RevokeAccepted } from "./decision-history";
import { AREA_LABEL } from "./issue-list";
import type { SecurityRow } from "./security-rows";

const inAYear = () =>
    new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10);

/**
 * A repository check, a package or a cloud item in the panel a code finding
 * opens in: what is wrong, how to fix it, where. The full report it comes
 * from is one link away, in Coverage.
 */
export function ItemPanel({
    row,
    onClose,
    onReport,
    ...navigation
}: PanelNavigation & {
    row: SecurityRow;
    onClose: () => void;
    /** Opens the report of its area at this item. */
    onReport?: () => void;
}) {
    const { item, check, accepted } = row;
    const [copied, setCopied] = useState(false);
    const fix = item.fullFix ?? item.fix;
    // A place of a check says what was found there, unless a table does.
    const places = check?.promptLines?.length
        ? check.promptLines.map((line) => ({ id: line, note: undefined }))
        : (check?.resources ??
          (item.places ?? []).map((id) => ({ id, note: undefined })));
    const what = check?.source ?? item.what;
    const repository =
        row.repository && "fullName" in row.repository
            ? row.repository.fullName
            : "";
    const copy = () => {
        ClipboardHelpers.copyTextToClipboard(queueItemPrompt(item, repository));
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
    };

    return (
        <SecurityPanel
            {...navigation}
            onClose={onClose}
            title={item.title}
            actions={
                <>
                    {check && !accepted && <AcceptCheck row={row} />}
                    <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        leftIcon={copied ? <CheckIcon /> : <CopyIcon />}
                        onClick={copy}>
                        {copied ? "Copied" : "Copy fix prompt"}
                    </Button>
                </>
            }
            meta={
                <>
                    <IssueSeverityLevelBadge severity={item.severity} />
                    <span>
                        {[
                            accepted ? "Dismissed" : "Open",
                            confidenceText(confidenceOf(item)),
                            `found ${formatDistanceToNowStrict(new Date(row.found), { addSuffix: true })}`,
                        ].join(" · ")}
                    </span>
                </>
            }
            place={[
                repository,
                AREA_LABEL[item.area],
                item.owner && `Owner ${item.owner}`,
            ]
                .filter(Boolean)
                .join(" · ")}>
            {accepted?.map((mark) => (
                <PanelCheck
                    key={mark.key}
                    title="Dismissed by the team"
                    actions={<Undo row={row} markKey={mark.key} />}>
                    <p>{mark.reason}</p>
                    <p className="text-text-tertiary text-xs">
                        {[
                            mark.by,
                            mark.at?.slice(0, 10),
                            mark.until &&
                                `it comes back on ${mark.until.slice(0, 10)}`,
                        ]
                            .filter(Boolean)
                            .join(" · ")}
                    </p>
                </PanelCheck>
            ))}

            {what && (
                <PanelBlock title="What is wrong">
                    <LongText text={what} />
                </PanelBlock>
            )}

            {fix && (
                <PanelBlock title="How to fix">
                    <LongText text={fix} />
                    {check?.fix.command && (
                        <SyntaxHighlight language="bash" wrap={false}>
                            {check.fix.command}
                        </SyntaxHighlight>
                    )}
                </PanelBlock>
            )}

            {places.length > 0 ? (
                <PanelBlock title={places.length > 1 ? "Places" : "Place"}>
                    <PlaceList
                        places={places.map(({ id, note }) => (
                            <span key={id}>
                                <code className="text-text-primary">{id}</code>
                                {note && <span className="block">{note}</span>}
                            </span>
                        ))}
                    />
                </PanelBlock>
            ) : (
                item.where && (
                    <PanelBlock title="Where">
                        <p>{item.where}</p>
                    </PanelBlock>
                )
            )}

            <PanelDetails>
                {(!!check?.standards?.length || onReport) && (
                    <PanelDetail
                        title="Technical details"
                        summary={check?.standards?.join(", ")}>
                        {check?.standards?.map((id) => {
                            const href = standardUrl(id);
                            return href ? (
                                <p key={id}>
                                    <Link
                                        href={href}
                                        target="_blank"
                                        className="text-text-secondary underline">
                                        {id}
                                    </Link>
                                </p>
                            ) : null;
                        })}
                        {onReport && (
                            <Button
                                type="button"
                                size="sm"
                                variant="helper"
                                onClick={onReport}>
                                Open the full report
                            </Button>
                        )}
                    </PanelDetail>
                )}
            </PanelDetails>
        </SecurityPanel>
    );
}

const useCanDecide = (row: SecurityRow) =>
    usePermission(
        Action.Create,
        ResourceType.SecurityScan,
        row.repository?.id ?? "",
    );

/** Dismissing a check accepts each of its places, until a review date. */
function AcceptCheck({ row }: { row: SecurityRow }) {
    const canDecide = useCanDecide(row);
    const { decideMany } = useAcceptedRisks(row.teamId, row.repository?.id);
    const [open, setOpen] = useState(false);
    const [saving, setSaving] = useState(false);
    if (!canDecide || !decideMany || !row.check) return null;
    const places = row.check.resources.flatMap((r) => (r.key ? [r.key] : []));

    return (
        <>
            <Button
                type="button"
                size="sm"
                variant="helper"
                onClick={() => setOpen(true)}>
                Dismiss
            </Button>
            <DismissFindingDialog
                open={open}
                withCategory={false}
                loading={saving}
                onCancel={() => setOpen(false)}
                onConfirm={async ({ reason, reviewOn }) => {
                    setSaving(true);
                    const ok = await decideMany(
                        // An image is one place, named by its check.
                        places.length ? places : [row.check!.key],
                        reason ?? "",
                        reviewOn ?? inAYear(),
                    );
                    setSaving(false);
                    if (ok) setOpen(false);
                    else
                        toast({
                            variant: "warning",
                            title: "Failed to dismiss this issue",
                        });
                }}
            />
        </>
    );
}

function Undo({ row, markKey }: { row: SecurityRow; markKey: string }) {
    const canDecide = useCanDecide(row);
    const { revoke } = useAcceptedRisks(row.teamId, row.repository?.id);
    if (!canDecide || !revoke) return null;
    return (
        <RevokeAccepted
            label="Reopen"
            onRevoke={(reason) => revoke(markKey, reason)}
        />
    );
}
