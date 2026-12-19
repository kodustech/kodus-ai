"use client";

import { Badge } from "@components/ui/badge";
import {
    AGENT_KIND_LABEL,
    changeText,
} from "@services/security-scans/agent-inventory";
import type { SecurityScan } from "@services/security-scans/types";

type Source = NonNullable<SecurityScan["applicationReport"]>["sources"][number];

const CHANGE_LABEL = { added: "New", removed: "Removed", changed: "Changed" };

/**
 * What changed in the repository's agents since an earlier scan: new and
 * removed skills and MCP servers, and changed commands, packages, versions,
 * addresses and variable names. Compared from the files only; Kodus never
 * starts an MCP server. Shown only when something changed.
 */
export function AgentChanges({ source }: { source: Source }) {
    const changes = source.agentChanges;
    const since = source.agentsSince;
    if (!since || (!changes?.length && !since.incomplete)) return null;
    const date = new Date(since.at).toLocaleDateString();
    const count = changes?.length ?? 0;
    return (
        <section
            aria-label="AI agent changes"
            className="space-y-2 rounded-xl border px-3 py-2.5">
            <header>
                <h5 className="text-xs font-medium">
                    {count} {count === 1 ? "agent change" : "agent changes"}{" "}
                    since the scan of {date}
                </h5>
                <p className="text-text-secondary text-xs">
                    Compared from the files only: Kodus never starts an MCP
                    server. Check that each change was meant to happen.
                    {since.incomplete &&
                        " Some agent files were not read in one of the scans, so removed agents are not listed."}
                </p>
            </header>
            <ul className="divide-y text-xs">
                {changes?.map((c, i) => (
                    <li
                        key={i}
                        className="flex flex-wrap items-center gap-2 py-2">
                        <Badge variant="helper">{CHANGE_LABEL[c.change]}</Badge>
                        <span className="text-text-secondary">
                            {AGENT_KIND_LABEL[c.kind]}
                        </span>
                        <code className="font-mono">{c.name ?? c.path}</code>
                        {c.name && (
                            <span className="text-text-secondary">
                                {c.path}
                            </span>
                        )}
                        {c.change === "changed" && (
                            <span className="text-text-secondary w-full">
                                {changeText(c)}
                            </span>
                        )}
                    </li>
                ))}
            </ul>
        </section>
    );
}
