"use client";

import { useMemo, useState } from "react";
import { Button } from "@components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@components/ui/dialog";
import { ErrorCard } from "@components/ui/error-card";
import { Skeleton } from "@components/ui/skeleton";
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
} from "@components/ui/table";
import type { IssueListItem } from "@services/issues/types";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { securityScanReportQuery } from "@services/security-scans/report-query";
import type { SecurityScan } from "@services/security-scans/types";
import { useQuery } from "@tanstack/react-query";
import { DownloadIcon, FileTextIcon } from "lucide-react";

import { repositoryKey } from "./repository-filter";
import { ENDED, includesArea, reportPresent } from "./security-overview";
import {
    reportHtml,
    securityReport,
    type SecurityReport,
} from "./security-report";
import { useSecurityRows } from "./security-rows";

type Props = { scans: SecurityScan[]; findings: IssueListItem[] };

function save(report: SecurityReport) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(
        new Blob([reportHtml(report)], { type: "text/html" }),
    );
    a.download = `security-report-${report.repository.replace(/[^\w.-]+/g, "-")}-${report.date}.html`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Opens the report of one repository, to read and then share. */
export function SecurityReportButton({ scans, findings }: Props) {
    const [open, setOpen] = useState(false);
    if (!scans.some((s) => ENDED.includes(s.status))) return null;
    return (
        <>
            <Button
                type="button"
                size="sm"
                variant="helper"
                className="self-end"
                leftIcon={<FileTextIcon />}
                onClick={() => setOpen(true)}>
                Report to share
            </Button>
            <Dialog open={open} onOpenChange={setOpen}>
                <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
                    <DialogHeader>
                        <DialogTitle>Report to share</DialogTitle>
                        <DialogDescription>
                            For a customer or an auditor. It says what was
                            checked and how many issues are open, never where
                            they are.
                        </DialogDescription>
                    </DialogHeader>
                    {/* Its reports are read only once it is asked for. */}
                    {open && <Report scans={scans} findings={findings} />}
                </DialogContent>
            </Dialog>
        </>
    );
}

function Report({ scans, findings: all }: Props) {
    // The page may show every repository: the report is of this one alone.
    const key = repositoryKey(scans[0].repository);
    const findings = useMemo(
        () => all.filter((f) => repositoryKey(f.repository) === key),
        [all, key],
    );
    const { rows, loading, unreadable, cut, notRead } = useSecurityRows({
        scans,
        findings,
    });
    const manage = usePermission(Action.Update, ResourceType.PluginSettings);
    const cloudScan = scans.find(
        (s) => ENDED.includes(s.status) && includesArea(s, "cloud"),
    );
    const supplyScan = scans.find(
        (s) => ENDED.includes(s.status) && includesArea(s, "supply"),
    );
    const supply = useQuery({
        ...securityScanReportQuery(supplyScan?.uuid ?? ""),
        enabled: !!supplyScan && reportPresent(supplyScan),
    });
    const cloud = useQuery({
        ...securityScanReportQuery(cloudScan?.uuid ?? ""),
        enabled: manage && !!cloudScan && reportPresent(cloudScan),
    });
    if (loading || cloud.isLoading || supply.isLoading)
        return (
            <div role="status" aria-label="Loading">
                <Skeleton className="h-40 rounded-xl" />
            </div>
        );
    // Counts without a part of the results would read as fewer issues.
    if (unreadable.length > 0 || cloud.isError || supply.isError)
        return (
            <ErrorCard
                role="alert"
                message="We couldn’t load all the results, so the report was not made. Close it and try again."
            />
        );
    const report = securityReport({
        repository: scans[0].repository.fullName ?? scans[0].repository.name,
        scans,
        rows,
        findings,
        accounts: cloud.data?.applicationReport?.accounts,
        supply: supply.data?.applicationReport?.sources,
        incomplete: cut.length > 0,
        earlierCloud: notRead.map((a) => a.at).sort()[0],
    });
    return (
        <>
            <div className="space-y-5 text-sm">
                {report.checked.some((c) => c.status !== "Checked") && (
                    <p role="note" className="text-warning">
                        Part of this was not read yet. Run the scan again before
                        you share it, so the report says more.
                    </p>
                )}
                <p>{report.summary}</p>
                <Part
                    title="What was checked"
                    head={["Area", "Status", "Detail"]}
                    rows={report.checked.map((c) => [
                        c.area,
                        c.status,
                        c.detail,
                    ])}
                />
                <Part
                    title="Open issues"
                    head={["Severity", "Confirmed", "Not confirmed yet"]}
                    rows={report.open.map((s) => [
                        s.severity,
                        s.confirmed,
                        s.unconfirmed,
                    ])}
                />
                {report.handled.length > 0 && (
                    <Part
                        title="Fixed and decided"
                        head={["What happened", "Issues"]}
                        rows={report.handled.map((h) => [h.label, h.count])}
                    />
                )}
                <ul className="text-text-secondary list-disc space-y-1 pl-5 text-xs">
                    {report.limits.map((l) => (
                        <li key={l}>{l}</li>
                    ))}
                </ul>
            </div>
            <DialogFooter>
                <p className="text-text-secondary mr-auto text-xs">
                    To get a PDF, open the file and print it.
                </p>
                <Button
                    type="button"
                    size="md"
                    variant="primary"
                    leftIcon={<DownloadIcon />}
                    onClick={() => save(report)}>
                    Download
                </Button>
            </DialogFooter>
        </>
    );
}

function Part({
    title,
    head,
    rows,
}: {
    title: string;
    head: string[];
    rows: (string | number)[][];
}) {
    return (
        <section className="space-y-2">
            <h3 className="font-medium">{title}</h3>
            <Table>
                <TableHeader>
                    <TableRow>
                        {head.map((h) => (
                            <TableHead key={h} className="max-sm:px-2">
                                {h}
                            </TableHead>
                        ))}
                    </TableRow>
                </TableHeader>
                <TableBody>
                    {rows.map((r) => (
                        <TableRow key={String(r[0])}>
                            {r.map((c, i) => (
                                <TableCell
                                    key={head[i]}
                                    className="[overflow-wrap:anywhere] max-sm:px-2">
                                    {c}
                                </TableCell>
                            ))}
                        </TableRow>
                    ))}
                </TableBody>
            </Table>
        </section>
    );
}
