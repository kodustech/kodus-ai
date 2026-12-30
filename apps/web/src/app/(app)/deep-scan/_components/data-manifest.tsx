"use client";

import type { DataManifest as Manifest } from "@services/security-scans/types";
import { Download } from "lucide-react";
import {
    Collapsible,
    CollapsibleContent,
    CollapsibleIndicator,
    CollapsibleTrigger,
} from "src/core/components/ui/collapsible";

/** What each way of reading is called on the screen. */
const VIA: Record<string, string> = {
    "tool": "agent tools",
    "exec": "command",
    "snippet": "code excerpt",
    "test-hints": "test hints",
    "derived": "parsed facts",
};

export function sizeOf(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const plural = (n: number, one: string, many: string) =>
    `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** The model without the way it is called ("openai_compatible:"). */
const modelName = (model?: string) =>
    model?.replace(/^[a-z_]+:/, "") || "unknown model";

const labelOf = (item: { path: string; repo?: string }) =>
    item.repo ? `${item.repo}: ${item.path}` : item.path;

function download(scanId: string, manifest: Manifest) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(
        new Blob([JSON.stringify(manifest, null, 2)], {
            type: "application/json",
        }),
    );
    a.download = `data-manifest-${scanId}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/**
 * Which files of the repository reached the model provider, and which
 * credential files the scan refused to read. Collapsed; the summary line is
 * always shown. A scan stored before the record existed says so.
 */
export function DataManifest({
    scanId,
    manifest,
    summarized,
}: {
    scanId: string;
    manifest?: Manifest;
    /** The model wrote a summary from the list of what was found. */
    summarized?: boolean;
}) {
    const sent = manifest?.totals;
    // Nothing to list: one line, and what the model did get.
    if (
        manifest &&
        sent &&
        !sent.pathsSent &&
        !sent.bytesSent &&
        !sent.unattributedBytes &&
        !sent.refusedCount &&
        !manifest.leftOut?.paths &&
        !manifest.later?.length
    )
        return (
            <p className="text-text-tertiary text-xs leading-5">
                No repository file was sent to the model.
                {summarized &&
                    ` The summary was written from issue titles, resource names and counts, sent to ${manifest.provider} (${modelName(manifest.model)}).`}
            </p>
        );
    return (
        <Collapsible className="border-card-lv3 rounded-xl border">
            <CollapsibleTrigger asChild>
                <button
                    type="button"
                    className="hover:bg-card-lv2/60 focus-visible:ring-ring flex w-full cursor-pointer items-center gap-2 rounded-xl px-3 py-2.5 text-left text-xs focus-visible:ring-2">
                    <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-1">
                        <span className="text-sm font-medium">
                            What was sent to the model
                        </span>
                        <span className="text-text-secondary min-w-0">
                            {manifest && sent
                                ? `Sent to ${manifest.provider} (${modelName(manifest.model)}): ${plural(sent.pathsSent, "file", "files")}, ${sizeOf(sent.bytesSent)}. Not sent: ${plural(sent.refusedCount, "credential file", "credential files")}.`
                                : "This scan ran before the data record existed."}
                        </span>
                    </span>
                    <CollapsibleIndicator className="text-text-secondary" />
                </button>
            </CollapsibleTrigger>
            {manifest && sent && (
                <CollapsibleContent className="space-y-4 px-3 text-xs">
                    <p className="text-text-secondary">
                        Credential files are never sent to the model. Deep Scan
                        refuses to read them.
                    </p>
                    <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
                        <dt className="text-text-secondary">Provider</dt>
                        <dd>{manifest.provider}</dd>
                        <dt className="text-text-secondary">Model</dt>
                        <dd>{manifest.model || "unknown"}</dd>
                        <dt className="text-text-secondary">Sent</dt>
                        <dd>
                            {plural(sent.pathsSent, "file", "files")},{" "}
                            {sizeOf(sent.bytesSent)}
                        </dd>
                    </dl>
                    <p className="text-text-secondary">
                        Bytes are the text of files that entered the
                        model&apos;s context (search output and reads), counted
                        once per line returned. They are not comparable with
                        tokens: tokens also count the instructions and the
                        conversation re-sent at each step.
                    </p>
                    <p>
                        The provider metered{" "}
                        {plural(
                            sent.promptInputTokens,
                            "input token",
                            "input tokens",
                        )}
                        .
                    </p>
                    {manifest.leftOut && manifest.leftOut.paths > 0 && (
                        <p>
                            Left out: {sizeOf(manifest.leftOut.bytes)} from{" "}
                            {plural(
                                manifest.leftOut.paths,
                                "data file",
                                "data files",
                            )}{" "}
                            (large data, lockfiles, minified bundles).
                        </p>
                    )}
                    {sent.unattributedBytes > 0 && (
                        <p>
                            Plus {sizeOf(sent.unattributedBytes)} of command
                            output that could not be tied to a file.
                        </p>
                    )}
                    <section className="space-y-2">
                        <h4 className="text-sm font-medium">
                            Sent to the model
                        </h4>
                        {manifest.paths.length ? (
                            <table className="w-full table-fixed text-left [overflow-wrap:anywhere]">
                                <thead className="text-text-secondary">
                                    <tr>
                                        <th className="w-3/5 pb-1 font-medium">
                                            Path
                                        </th>
                                        <th className="pb-1 font-medium">
                                            Size
                                        </th>
                                        <th className="pb-1 font-medium">
                                            Via
                                        </th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {manifest.paths.map((p) => (
                                        <tr
                                            key={`${p.repo ?? ""}\0${p.path}`}
                                            className="border-card-lv3 border-t">
                                            <td className="py-1 pr-2">
                                                <code>{labelOf(p)}</code>
                                            </td>
                                            <td className="py-1 pr-2 tabular-nums">
                                                {sizeOf(p.bytes)}
                                            </td>
                                            <td className="py-1">
                                                via{" "}
                                                {p.via
                                                    .map((v) => VIA[v] ?? v)
                                                    .join(", ")}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        ) : (
                            <p className="text-text-secondary">
                                No repository file was sent.
                            </p>
                        )}
                        {manifest.truncated ? (
                            <p className="text-text-secondary">
                                The list shows the first 2,000 paths by size.
                                Totals include every path.
                            </p>
                        ) : null}
                    </section>
                    <section className="space-y-2">
                        <h4 className="text-sm font-medium">
                            Not sent to the model
                        </h4>
                        {manifest.refused.length ? (
                            <ul className="space-y-1 [overflow-wrap:anywhere]">
                                {manifest.refused.map((r) => (
                                    <li key={`${r.repo ?? ""}\0${r.path}`}>
                                        {labelOf(r)} is a credential file. Deep
                                        Scan does not read it.
                                    </li>
                                ))}
                            </ul>
                        ) : (
                            <p className="text-text-secondary">
                                No credential file was asked for.
                            </p>
                        )}
                    </section>
                    {manifest.later?.length ? (
                        <section className="space-y-2">
                            <h4 className="text-sm font-medium">
                                Read by fix checks after the scan
                            </h4>
                            <ul className="space-y-1 [overflow-wrap:anywhere]">
                                {manifest.later.map((l) => (
                                    <li key={`${l.at}\0${l.path}`}>
                                        {l.refused
                                            ? `${l.path} is a credential file. Deep Scan does not read it.`
                                            : `${l.path}  ${sizeOf(l.bytes)}  via fix check`}
                                    </li>
                                ))}
                            </ul>
                        </section>
                    ) : null}
                    <button
                        type="button"
                        className="bg-card-lv2 hover:bg-card-lv3 inline-flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium"
                        onClick={() => download(scanId, manifest)}>
                        <Download className="size-3.5" aria-hidden />
                        Download manifest (JSON)
                    </button>
                </CollapsibleContent>
            )}
        </Collapsible>
    );
}
