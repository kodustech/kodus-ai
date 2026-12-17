import type { Issue } from "./cloud-issues";
import type { SecurityScan } from "./types";

export type Source = NonNullable<
    SecurityScan["applicationReport"]
>["sources"][number];

/**
 * Our words for each rule: the report carries a rule id, a place and facts
 * we wrote, never text from the repository's files.
 */
const RULES: RuleCopy = {
    "workflow-untrusted-input": {
        title: "AI agent runs on text anyone can write",
        source: "A comment, issue or fork can carry instructions the agent follows",
        fix: "Give the job only what the agent needs: permissions limited to what it posts (for example pull-requests: write, contents: read), only the model's key as a secret, and no shell or network tools. Keep it off pull_request_target with a checkout of the pull request's code, and start it only for people with write access.",
    },
    "hook-remote-script": {
        title: "Agent hook runs a script from the internet",
        source: "Whoever controls that URL runs code on every developer's machine",
        fix: "Commit the script to the repository and call it by path, or pin it by checksum before running it. A hook runs without asking, every time the agent starts or acts.",
    },
    "agent-unrestricted-shell": {
        title: "Agent may run any shell command without asking",
        source: "A prompt injection becomes a command on the developer's machine",
        fix: "Replace the blanket rule with the commands the team actually runs (for example Bash(pnpm test:*)), and keep permission prompts on.",
    },
    "mcp-unpinned": {
        title: "MCP server not pinned to a version",
        source: "A new publish changes what your agents run, with no commit",
        fix: "Pin an exact version in the server's arguments (package@1.2.3), and update it through a pull request like any dependency.",
    },
    "mcp-plain-http": {
        title: "MCP server reached over plain HTTP",
        source: "Anyone on the network can read or change what the agent receives",
        fix: "Use the server's https:// URL. If it has none, run it locally instead.",
    },
    "mcp-literal-secret": {
        title: "Secret written in the MCP config",
        source: "Everyone who can read the repository has it",
        fix: "Revoke the secret now, then read it from an environment variable in the config and keep the value out of the repository. Removing it from the file does not remove it from Git history.",
    },
    "hidden-instructions": {
        title: "Hidden characters in agent instructions",
        source: "The agent reads text a reviewer cannot see",
        fix: "Open the file with invisible characters shown (or run grep -nP '[\\x{200B}-\\x{200F}\\x{202A}-\\x{202E}\\x{2060}-\\x{2069}\\x{E0000}-\\x{E007F}]' on it), remove them, and check who added them.",
    },
};

const rank = { critical: 0, high: 1, medium: 2, low: 3 } as const;

type Risk = NonNullable<Source["agentRisks"]>[number];
export type RuleCopy = Record<
    string,
    { title: string; source: string; fix: string }
>;

/** One issue per rule, with each place it was found, worst first. */
export function ruleIssues(
    sources: Source[],
    risks: (source: Source) => Risk[] | undefined,
    copyByRule: RuleCopy,
    prefix: string,
): Issue[] {
    const byRule = new Map<string, Issue>();
    for (const source of sources)
        for (const risk of risks(source) ?? []) {
            const copy = copyByRule[risk.rule];
            if (!copy) continue;
            let issue = byRule.get(risk.rule);
            if (!issue) {
                issue = {
                    key: prefix + ":" + risk.rule,
                    kind: "hygiene",
                    title: copy.title,
                    severity: risk.severity,
                    source: copy.source,
                    fix: { text: copy.fix },
                    resources: [],
                };
                byRule.set(risk.rule, issue);
            }
            if (rank[risk.severity] < rank[issue.severity])
                issue.severity = risk.severity;
            issue.resources.push({
                id:
                    (sources.length > 1
                        ? source.repository.fullName + "/"
                        : "") +
                    risk.path +
                    (risk.line ? ":" + risk.line : ""),
                title: copy.title,
                note: [risk.name, ...(risk.facts ?? [])]
                    .filter(Boolean)
                    .join(" · "),
            });
        }
    return [...byRule.values()].sort(
        (a, b) =>
            rank[a.severity] - rank[b.severity] ||
            b.resources.length - a.resources.length,
    );
}

/** One issue per agent rule, with each place it was found. */
export const agentIssues = (sources: Source[]): Issue[] =>
    ruleIssues(sources, (s) => s.agentRisks, RULES, "agent");
