"use client";

import { useState } from "react";
import { Badge } from "@components/ui/badge";
import { Button } from "@components/ui/button";
import {
    Table,
    TableBody,
    TableCell,
    TableContainer,
    TableHead,
    TableHeader,
    TableRow,
} from "@components/ui/table";
import {
    ACTIONS_UNREAD,
    type UnpinnedActionRow,
    type UnpinnedActionTable,
} from "@libs/security-scan/domain/repository-checks";
import { Copy } from "lucide-react";
import { ClipboardHelpers } from "src/core/utils/clipboard";

/** Places shown in a cell before the rest fold away; the copy has all. */
const SHOWN = 3;

function Places({ row }: { row: UnpinnedActionRow }) {
    const [all, setAll] = useState(false);
    const shown = all ? row.places : row.places.slice(0, SHOWN);
    const more = row.places.length - SHOWN;
    return (
        <div className="space-y-0.5">
            {shown.map((p) => (
                <code key={p.text} className="block break-all">
                    {p.text}
                </code>
            ))}
            {more > 0 && (
                <Button
                    size="xs"
                    variant="helper"
                    onClick={() => setAll((v) => !v)}>
                    {all ? "Show fewer" : `Show ${more} more`}
                </Button>
            )}
        </div>
    );
}

/**
 * Every unpinned action once, with the tag in use and each place it is
 * written, publish and deploy workflows first. Kodus does not look up the
 * commit: the person runs the command for each action.
 */
export function UnpinnedActionsTable({
    table,
}: {
    table: UnpinnedActionTable;
}) {
    const [copied, setCopied] = useState(false);
    const lookups = table.rows.flatMap((r) => r.lookups);
    const n = table.rows.length;
    return (
        <div className="space-y-2">
            <p className="font-medium">
                {n === 1
                    ? "1 action is not pinned to a commit, in "
                    : `${n} actions are not pinned to a commit, in `}
                {table.files === 1
                    ? "1 workflow file."
                    : `${table.files} workflow files.`}
            </p>
            <p className="text-text-secondary">
                Kodus does not look up the commit for you. Run the command for
                each action, check the commit is the release you expect, then
                pin it.
            </p>
            <TableContainer>
                <Table className="text-xs">
                    <TableHeader>
                        <TableRow>
                            <TableHead>Action</TableHead>
                            <TableHead>Current tag</TableHead>
                            <TableHead>Files and lines</TableHead>
                        </TableRow>
                    </TableHeader>
                    <TableBody>
                        {table.rows.map((row) => (
                            <TableRow key={row.action}>
                                <TableCell className="align-top">
                                    <code className="break-all">
                                        {row.action}
                                    </code>
                                    {row.badge && (
                                        <div className="mt-1">
                                            <Badge variant="helper">
                                                {row.badge}
                                            </Badge>
                                        </div>
                                    )}
                                </TableCell>
                                <TableCell className="align-top">
                                    {row.tags.join(", ")}
                                </TableCell>
                                <TableCell className="align-top">
                                    <Places row={row} />
                                </TableCell>
                            </TableRow>
                        ))}
                    </TableBody>
                </Table>
            </TableContainer>
            {lookups.length > 0 && (
                <Button
                    size="xs"
                    variant="cancel"
                    leftIcon={<Copy />}
                    onClick={() => {
                        ClipboardHelpers.copyTextToClipboard(
                            lookups.join("\n"),
                        );
                        setCopied(true);
                    }}>
                    {copied ? "Copied" : "Copy lookup commands"}
                </Button>
            )}
            {table.idTokenNote && (
                <p className="text-text-secondary">{table.idTokenNote}</p>
            )}
            {table.stale && (
                <p className="text-text-secondary">{ACTIONS_UNREAD}</p>
            )}
        </div>
    );
}

/** An issue stored before the table: its list stays, with the way to the table. */
export const UnpinnedActionsOld = () => (
    <p className="text-text-secondary">{ACTIONS_UNREAD}</p>
);
