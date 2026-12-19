import type { AgentChange, AgentEntry, AgentKind } from "./types";

export const AGENT_KIND_LABEL: Record<AgentKind, string> = {
    instructions: "Instructions",
    skill: "Skill",
    command: "Command",
    subagent: "Subagent",
    mcp: "MCP server",
    settings: "Agent settings",
    workflow: "CI agent job",
};

const FIELD_LABEL: Record<string, string> = {
    content: "Content",
    command: "Command",
    package: "Package",
    version: "Version",
    url: "Address",
    env: "Variables",
    headers: "Headers",
    hooks: "Hooks",
    allow: "Allowed commands",
    bypass: "Skips permission prompts",
    jobs: "Jobs",
    grants: "Runs without asking",
};

/** What one entry declares, in one line: names and counts only. */
export function agentDetails(entry: AgentEntry): string {
    const parts: string[] = [];
    const { mcp, settings, workflow } = entry;
    if (mcp) {
        if (mcp.package)
            parts.push(
                mcp.package + "@" + (mcp.version ?? "no version pinned"),
            );
        else if (mcp.command) parts.push(mcp.command);
        if (mcp.url) parts.push(mcp.url);
        if (mcp.env?.length) parts.push("variables: " + mcp.env.join(", "));
        if (mcp.headers?.length)
            parts.push("headers: " + mcp.headers.join(", "));
    }
    if (settings) {
        if (settings.hooks.length)
            parts.push("hooks: " + settings.hooks.join(", "));
        parts.push(
            settings.allow +
                (settings.allow === 1
                    ? " allowed command"
                    : " allowed commands"),
        );
        if (settings.bypass) parts.push("skips permission prompts");
    }
    if (workflow) parts.push("jobs: " + workflow.jobs.join(", "));
    if (entry.grants?.length)
        parts.push("runs without asking: " + entry.grants.join(", "));
    return parts.join(" · ") || "—";
}

/** One change, as a sentence of what moved: never file text. */
export function changeText(change: AgentChange): string {
    if (change.change === "added") return "New";
    if (change.change === "removed") return "Removed";
    return (change.details ?? [])
        .map((d) =>
            d.field === "content"
                ? "Content changed"
                : `${FIELD_LABEL[d.field] ?? d.field}: ${d.before ?? "none"} → ${d.after ?? "none"}`,
        )
        .join(" · ");
}
