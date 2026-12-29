import { AGENT_CLASS_NOUN } from "./read-gaps";
import type { AgentChange, AgentEntry, AgentKind, SecurityScan } from "./types";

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
    if (change.change === "detected") return "Newly detected";
    if (change.change === "removed") return "Removed";
    return (change.details ?? [])
        .map((d) =>
            d.field === "content"
                ? "Content changed"
                : `${FIELD_LABEL[d.field] ?? d.field}: ${d.before ?? "none"} → ${d.after ?? "none"}`,
        )
        .join(" · ");
}

type AgentSources = NonNullable<SecurityScan["applicationReport"]>["sources"];
type Class =
    "workflows" | "skills" | "mcp" | "settings" | "catalogs" | "instructions";

const CLASS_LABEL: Record<Class, string> = {
    workflows: "workflows",
    skills: "skills",
    mcp: "MCP servers",
    settings: "settings",
    catalogs: "plugin catalogs",
    instructions: "instructions",
};
const CLASS_ORDER: Class[] = [
    "workflows",
    "skills",
    "mcp",
    "settings",
    "catalogs",
    "instructions",
];
const upper = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

type Unread = NonNullable<
    NonNullable<
        SecurityScan["applicationReport"]
    >["sources"][number]["agentUnread"]
>[number];

const UNREAD_CAUSE: Record<Unread["reason"], string> = {
    count: "past the file limit",
    bytes: "past the size budget",
    size: "larger than 256 KiB",
    failed: "could not be read",
    denied: "credential files, never read",
};

/** One group of files that were not read: the count and the cause. */
export const agentUnreadSummary = (u: Unread) =>
    `${upper(AGENT_CLASS_NOUN[u.class] ?? u.class)} not read: ${u.paths.length + (u.more ?? 0)} (${UNREAD_CAUSE[u.reason]})`;

/** The paths of one group, and that the list stops at 50. */
export const agentUnreadPaths = (u: Unread) =>
    `Not read: ${u.paths.join(", ")}.` +
    (u.more ? ` The first ${u.paths.length} are shown.` : "");

/**
 * What the agent checks read, in the coverage vocabulary: how many agent
 * files exist, how many were read, per kind. `none` is a repository with no
 * agent files at all; `caveat` is said next to "no risks found" when part
 * of the surface was not read.
 */
export function agentCoverageText(sources: AgentSources): {
    line: string;
    notes: string[];
    caveat?: string;
    none: boolean;
} {
    const total: Partial<Record<Class, { found: number; read: number }>> = {};
    let recorded = false;
    for (const s of sources)
        for (const [cls, c] of Object.entries(s.agentCoverage ?? {})) {
            recorded = true;
            const t = (total[cls as Class] ??= { found: 0, read: 0 });
            t.found += c.found;
            t.read += c.read;
        }
    if (!recorded) {
        const entries = sources.flatMap((s) => s.agents ?? []);
        // A source without a list was never read for agents: not "none".
        if (
            !entries.length &&
            sources.every((s) => s.agents && !s.agentsIncomplete)
        )
            return {
                line: "No agent files found: no workflows, skills, MCP servers, agent settings or instruction files in this repository.",
                notes: [],
                none: true,
            };
        const count = (kinds: AgentKind[]) =>
            entries.filter((e) => kinds.includes(e.kind)).length;
        const parts = [
            ["workflows", count(["workflow"])],
            ["skills", count(["skill", "command", "subagent"])],
            ["MCP servers", count(["mcp"])],
            ["settings", count(["settings"])],
            ["instructions", count(["instructions"])],
        ].filter(([, n]) => n);
        const none = !count(["workflow", "skill", "command", "subagent"]);
        return {
            line:
                `Read ${entries.length} agent files` +
                (parts.length
                    ? " (" + parts.map(([k, n]) => `${k} ${n}`).join(", ") + ")"
                    : "") +
                ". This scan did not record how many exist" +
                (none ? ", and it read no workflows or skills" : "") +
                ". Run a new scan to see them.",
            notes: [],
            caveat: "Not every agent file was read, so risks in the others may be missing.",
            none: false,
        };
    }
    const classes = CLASS_ORDER.filter((c) => total[c]?.found);
    const found = classes.reduce((n, c) => n + total[c]!.found, 0);
    const read = classes.reduce((n, c) => n + total[c]!.read, 0);
    const cut = classes.filter((c) => total[c]!.read < total[c]!.found);
    const notes = cut.map((c) => {
        const missed = total[c]!.found - total[c]!.read;
        return `${upper(AGENT_CLASS_NOUN[c] ?? c)}: ${total[c]!.read} of ${total[c]!.found} read. Not read: ${missed}.`;
    });
    const names = cut.map((c) => CLASS_LABEL[c]);
    const others = cut.reduce(
        (n, c) => n + total[c]!.found - total[c]!.read,
        0,
    );
    const label = names.join(" and ");
    // Nothing on record for a repository that has, or may have, agent files:
    // the counts above are of the others only.
    const unknown = sources.filter(
        (s) =>
            !s.agentCoverage &&
            (!s.agents || s.agentsIncomplete || s.agents.length > 0),
    ).length;
    const caveats = [
        cut.length &&
            `${label.charAt(0).toUpperCase() + label.slice(1)} were read only in part, so risks in the other ${others} may be missing.`,
        unknown &&
            `${unknown === 1 ? "One repository has" : `${unknown} repositories have`} no record of how many agent files were read, so risks there may be missing.`,
    ].filter(Boolean);
    return {
        line:
            `Read ${read} of ${found} agent files: ` +
            classes
                .map(
                    (c) =>
                        `${CLASS_LABEL[c]} ${total[c]!.read} of ${total[c]!.found}`,
                )
                .join(", ") +
            ".",
        notes,
        ...(caveats.length ? { caveat: caveats.join(" ") } : {}),
        none: false,
    };
}
