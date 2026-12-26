"use client";

import { Badge } from "@components/ui/badge";
import {
    AGENT_KIND_LABEL,
    changeText,
} from "@services/security-scans/agent-inventory";
import { scanDate, scanLabel } from "@services/security-scans/report-changes";
import type { SecurityScan } from "@services/security-scans/types";

type Change = NonNullable<Source["agentChanges"]>[number];
type Source = NonNullable<SecurityScan["applicationReport"]>["sources"][number];

const CHANGE_LABEL = {
    added: "New",
    removed: "Removed",
    changed: "Changed",
    detected: "Newly read",
};

/**
 * What changed in the repository's agents since an earlier scan: new and
 * removed skills and MCP servers, and changed commands, packages, versions,
 * addresses and variable names. Compared from the files only; Kodus never
 * starts an MCP server. Shown only when something changed.
 */
export function AgentChanges({
    source,
    baseline,
}: {
    source: Source;
    /** The report's one baseline (report.since). */
    baseline?: { scanId: string; at: string };
}) {
    const changes = source.agentChanges;
    const since = source.agentsSince;
    if (!since) return null;
    if (since.unavailable)
        return (
            <section
                aria-label="AI agent changes"
                className="rounded-xl border px-3 py-2.5">
                <p className="text-text-secondary text-xs">
                    Not compared: AI agents. The scan of {scanLabel(since)}{" "}
                    {since.notSelected
                        ? "did not include Infrastructure."
                        : (since.scanner ?? 1) < 2
                          ? "was made by an older scanner that could not read this."
                          : "did not read every agent file."}
                </p>
            </section>
        );
    const twoScans = !!baseline && baseline.scanId !== since.scanId;
    if (!changes?.length && !since.incomplete && !twoScans) return null;
    const date = scanDate(since.at);
    const detected =
        changes?.filter((c) => c.change === "detected").length ?? 0;
    const count = (changes?.length ?? 0) - detected;
    return (
        <section
            aria-label="AI agent changes"
            className="space-y-2 rounded-xl border px-3 py-2.5">
            <header>
                <h5 className="text-xs font-medium">
                    {`${count} agent ${count === 1 ? "file" : "files"} changed since the scan of ${date}.`}
                    {detected > 0 &&
                        ` ${detected} more ${detected === 1 ? "is" : "are"} read for the first time.`}
                </h5>
                {twoScans && (
                    <p className="text-text-secondary text-xs">
                        This report compared two scans: {scanLabel(baseline)}{" "}
                        and {scanLabel(since)}. The agent files were compared
                        with the second.
                    </p>
                )}
                {detected > 0 && (
                    <p className="text-text-secondary text-xs">
                        Kodus now reads this kind of file. The file may have
                        been there before.
                    </p>
                )}
                <p className="text-text-secondary text-xs">
                    Compared from the files only: Kodus never starts an MCP
                    server. Check that each change was meant to happen.
                    {since.incomplete &&
                        " Some agent files were not read in one of the scans, so removed agents are not listed."}
                </p>
            </header>
            {count > 0 && (
                <ChangeList
                    changes={changes!.filter((c) => c.change !== "detected")}
                />
            )}
            {detected > 0 && (
                <details className="text-xs">
                    <summary className="text-text-secondary hover:text-text-primary w-fit cursor-pointer font-medium">
                        {detected === 1
                            ? "Show the file read for the first time"
                            : `Show the ${detected} files read for the first time`}
                    </summary>
                    <ChangeList
                        changes={changes!.filter(
                            (c) => c.change === "detected",
                        )}
                    />
                </details>
            )}
        </section>
    );
}

function ChangeList({ changes }: { changes: Change[] }) {
    return (
        <ul className="divide-y text-xs">
            {changes.map((c, i) => (
                <li key={i} className="flex flex-wrap items-center gap-2 py-2">
                    <Badge variant="helper">{CHANGE_LABEL[c.change]}</Badge>
                    <span className="text-text-secondary">
                        {AGENT_KIND_LABEL[c.kind]}
                    </span>
                    <code className="font-mono">{c.name ?? c.path}</code>
                    {c.name && (
                        <span className="text-text-secondary">{c.path}</span>
                    )}
                    {c.change === "changed" && (
                        <span className="text-text-secondary w-full">
                            {changeText(c)}
                        </span>
                    )}
                </li>
            ))}
        </ul>
    );
}
