"use client";

import { useState } from "react";
import { Button } from "@components/ui/button";
import { agentIssues } from "@services/security-scans/agent-issues";
import { fixPrompt } from "@services/security-scans/agent-prompt";
import type { Issue } from "@services/security-scans/cloud-issues";
import {
    containerIssues,
    secretIssues,
    terraformIssues,
} from "@services/security-scans/container-issues";
import { imageIssues } from "@services/security-scans/image-issues";
import type { SecurityScan } from "@services/security-scans/types";
import { Copy } from "lucide-react";
import {
    anchor,
    FixFirst,
    IssueRow,
} from "src/app/(app)/settings/plugins/_components/cloud-account-check";
import { ClipboardHelpers } from "src/core/utils/clipboard";

type Sources = NonNullable<SecurityScan["applicationReport"]>["sources"];

/** A list of issues with what to fix first, as the cloud check shows them. */
function ChecksSection({
    title,
    why,
    count,
    clean,
    issues,
}: {
    title: string;
    why: string;
    count: string;
    clean: string;
    issues: Issue[];
}) {
    const [open, setOpen] = useState<string[]>([]);
    const [picked, setPicked] = useState<string[]>([]);
    const [copied, setCopied] = useState(false);
    const chosen = issues.filter((i) => picked.includes(i.key));
    const show = (key: string) => {
        setOpen((o) => (o.includes(key) ? o : [...o, key]));
        requestAnimationFrame(() =>
            document
                .getElementById(anchor(key))
                ?.scrollIntoView?.({ behavior: "smooth", block: "start" }),
        );
    };
    return (
        <section aria-label={title} className="space-y-3">
            <header>
                <h4 className="flex items-center justify-between font-medium">
                    {title}
                    <span className="text-text-secondary text-xs font-normal">
                        {issues.length ? count : clean}
                    </span>
                </h4>
                <p className="text-text-secondary text-xs">{why}</p>
            </header>
            <FixFirst
                issues={issues.filter(
                    (i) => i.severity === "critical" || i.severity === "high",
                )}
                onShow={show}
            />
            {issues.length > 1 && (
                <div className="flex items-center justify-end gap-2">
                    <Button
                        size="xs"
                        variant="cancel"
                        onClick={() =>
                            setPicked(
                                chosen.length === issues.length
                                    ? []
                                    : issues.map((i) => i.key),
                            )
                        }>
                        {chosen.length === issues.length
                            ? "Clear selection"
                            : "Select all"}
                    </Button>
                    <Button
                        size="xs"
                        variant="cancel"
                        leftIcon={<Copy />}
                        disabled={!chosen.length}
                        onClick={() => {
                            ClipboardHelpers.copyTextToClipboard(
                                fixPrompt(chosen),
                            );
                            setCopied(true);
                        }}>
                        {copied && chosen.length
                            ? "Copied"
                            : chosen.length
                              ? `Copy prompt for ${chosen.length} selected`
                              : "Select issues to copy one prompt"}
                    </Button>
                </div>
            )}
            {issues.length > 0 && (
                <ul className="divide-y rounded-lg border">
                    {issues.map((issue) => (
                        <IssueRow
                            key={issue.key}
                            issue={issue}
                            open={open.includes(issue.key)}
                            selected={picked.includes(issue.key)}
                            onSelect={(on) => {
                                setCopied(false);
                                setPicked((all) =>
                                    on
                                        ? [...all, issue.key]
                                        : all.filter((k) => k !== issue.key),
                                );
                            }}
                            onToggle={(o) =>
                                setOpen((all) =>
                                    o
                                        ? [...all, issue.key]
                                        : all.filter((k) => k !== issue.key),
                                )
                            }
                        />
                    ))}
                </ul>
            )}
        </section>
    );
}

/**
 * Images that are not pinned to a digest, moving ones first, each with
 * the lines that use it and how to pin it. Read from the inventory only; no
 * registry is called.
 */
export function ImageChecks({ sources }: { sources: Sources }) {
    const images = sources.reduce(
        (n, s) => n + s.resources.filter((r) => r.kind === "image").length,
        0,
    );
    if (!images) return null;
    const issues = imageIssues(sources);
    return (
        <ChecksSection
            title="Images"
            why="An image not pinned to a digest can change without a commit: the same Dockerfile, Compose file or manifest runs something else, and a compromised tag reaches production."
            count={issues.length + " not pinned to a digest"}
            clean="All pinned to a digest"
            issues={issues}
        />
    );
}

/**
 * What the repository lets its AI agents do: CI jobs that hand text anyone
 * can write to an agent, hooks, MCP servers and hidden instructions. Shown
 * only when the scan found something: a clean result proves little, since
 * only the files it knows are read.
 */
export function AgentChecks({ sources }: { sources: Sources }) {
    const issues = agentIssues(sources);
    if (!issues.length) return null;
    return (
        <ChecksSection
            title="AI agents"
            why="Files that tell an AI agent what to run and what to trust. Anyone who can write them, or a comment the agent reads, can steer it. Kodus reads these files and never runs them."
            count={issues.length + (issues.length === 1 ? " issue" : " issues")}
            clean=""
            issues={issues}
        />
    );
}

/**
 * Credentials written anywhere in the repository, found by their published
 * shapes. Only the kind and the line are kept, never the value. Shown only
 * when the scan found something.
 */
export function SecretChecks({ sources }: { sources: Sources }) {
    const issues = secretIssues(sources);
    if (!issues.length) return null;
    const places = issues.reduce((n, i) => n + i.resources.length, 0);
    const more = sources.some((s) => s.secretsMore);
    return (
        <ChecksSection
            title="Leaked credentials"
            why={
                "Keys, tokens and passwords written in the repository's files, in every clone and fork. Kodus looks at every file by the shapes providers publish, and keeps only the kind and the line, never the value. For an AWS key it keeps the first and last four characters of its ID and, when a connected account has Leaked keys on, whether the key still works." +
                (more
                    ? ` The repository has more than the ${places} places listed: places outside tests and examples come first. Search it for the rest.`
                    : "")
            }
            count={
                places +
                (more ? "+" : "") +
                (places === 1 && !more ? " place" : " places")
            }
            clean=""
            issues={issues}
        />
    );
}

/**
 * How the repository runs its containers: privileged or root containers,
 * host mounts and namespaces, capabilities, missing limits, and builds that
 * fetch code without checking it. Shown only when the scan found something.
 */
export function ContainerChecks({ sources }: { sources: Sources }) {
    const issues = containerIssues(sources);
    if (!issues.length) return null;
    return (
        <ChecksSection
            title="Containers"
            why="How your Dockerfiles, Compose files and Kubernetes manifests run containers. A container with too much access turns one bug in the app into control of the host. Kodus reads these files and never builds or applies them."
            count={issues.length + (issues.length === 1 ? " issue" : " issues")}
            clean=""
            issues={issues}
        />
    );
}

export function TerraformChecks({ sources }: { sources: Sources }) {
    const issues = terraformIssues(sources);
    if (!issues.length) return null;
    return (
        <ChecksSection
            title="Terraform"
            why="How your Terraform sets up the cloud: open admin ports, public storage and databases, missing encryption, policies that allow everything. Kodus reads the files and never plans or applies them."
            count={issues.length + (issues.length === 1 ? " issue" : " issues")}
            clean=""
            issues={issues}
        />
    );
}
