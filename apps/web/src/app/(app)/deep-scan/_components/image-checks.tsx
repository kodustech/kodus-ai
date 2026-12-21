"use client";

import {
    createContext,
    useContext,
    useEffect,
    useState,
    type ReactNode,
} from "react";
import { Button } from "@components/ui/button";
import {
    useAcceptedRisks,
    type AcceptedRisk,
} from "@services/security-scans/accepted-risks";
import { acceptedView } from "@services/security-scans/accepted-view";
import { agentCoverageText } from "@services/security-scans/agent-inventory";
import { agentIssues } from "@services/security-scans/agent-issues";
import { fixPrompt } from "@services/security-scans/agent-prompt";
import type { Issue } from "@services/security-scans/cloud-issues";
import {
    containerIssues,
    secretIssues,
    sensitiveIssues,
    terraformIssues,
    type LiveCheck,
} from "@services/security-scans/container-issues";
import type { DecisionEntry } from "@services/security-scans/decisions";
import {
    imageIssues,
    isBuildContextIssue,
} from "@services/security-scans/image-issues";
import type { SecurityScan } from "@services/security-scans/types";
import { ChevronRight, Copy } from "lucide-react";
import {
    anchor,
    FixFirst,
    IssueRow,
    NeedsReview,
} from "src/app/(app)/settings/plugins/_components/cloud-account-check";
import { ClipboardHelpers } from "src/core/utils/clipboard";

import { DecisionHistory, RevokeAccepted } from "./decision-history";

type Sources = NonNullable<SecurityScan["applicationReport"]>["sources"];

const Accepted = createContext<{
    marks: AcceptedRisk[];
    decide?: (key: string, reason: string, until?: string) => Promise<boolean>;
    revoke?: (key: string, reason: string) => Promise<boolean>;
    history?: (key: string) => Promise<DecisionEntry[]>;
    historyKey?: unknown[];
    decideMany?: (
        keys: string[],
        reason: string,
        until?: string,
    ) => Promise<boolean>;
}>({ marks: [] });

/** The repository's accepted checks, for every checks section below it. */
export function AcceptedChecksProvider({
    teamId,
    repositoryId,
    children,
}: {
    teamId?: string;
    repositoryId?: string;
    children: ReactNode;
}) {
    const value = useAcceptedRisks(teamId, repositoryId);
    return <Accepted.Provider value={value}>{children}</Accepted.Provider>;
}

/** A list of issues with what to fix first, as the cloud check shows them. */
function ChecksSection({
    title,
    why,
    count,
    clean,
    issues: found,
    notes = [],
    focus,
}: {
    title: string;
    why: string;
    count: string;
    clean: string;
    issues: Issue[];
    /** Lines under the explanation: what was read, and what was not. */
    notes?: string[];
    /** A check key a link opened: its row opens and scrolls into view. */
    focus?: string;
}) {
    const { marks, decide, decideMany, revoke, history, historyKey } =
        useContext(Accepted);
    // A place is hidden only by a mark of its own. Past its review date it is
    // back in the list until decided again.
    const view = acceptedView(found, marks);
    const { issues, accepted, due } = view;
    const [open, setOpen] = useState<string[]>([]);
    const [picked, setPicked] = useState<string[]>([]);
    const [copied, setCopied] = useState(false);
    const chosen = issues.filter((i) => picked.includes(i.key));
    // Development and test files, and names the build passes in, are listed
    // apart and never in Fix first.
    const dev = issues.filter((i) => i.group === "dev");
    const context = issues.filter(
        (i) => i.group !== "dev" && isBuildContextIssue(i),
    );
    const main = issues.filter(
        (i) => i.group !== "dev" && !isBuildContextIssue(i),
    );
    const devPlaces = dev.reduce((n, i) => n + i.resources.length, 0);
    const row = (issue: Issue) => (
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
            onIgnore={decide}
            onIgnoreMany={decideMany}
        />
    );
    const quiet = (label: ReactNode, list: Issue[]) => (
        <details className="group/quiet rounded-lg border">
            <summary className="text-text-secondary flex cursor-pointer items-center gap-2 px-3 py-2 text-xs">
                <ChevronRight className="size-3.5 transition-transform group-open/quiet:rotate-90" />
                {label}
            </summary>
            <ul className="divide-y border-t">{list.map(row)}</ul>
        </details>
    );
    const show = (key: string) => {
        setOpen((o) => (o.includes(key) ? o : [...o, key]));
        requestAnimationFrame(() =>
            document
                .getElementById(anchor(key))
                ?.scrollIntoView?.({ behavior: "smooth", block: "start" }),
        );
    };
    useEffect(() => {
        if (focus && found.some((i) => i.key === focus)) show(focus);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [focus]);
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
                {notes.map((note) => (
                    <p key={note} className="text-xs">
                        {note}
                    </p>
                ))}
            </header>
            <FixFirst
                issues={main.filter(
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
                                chosen.length === main.length
                                    ? []
                                    : main.map((i) => i.key),
                            )
                        }>
                        {chosen.length === main.length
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
            {main.length > 0 && (
                <ul className="divide-y rounded-lg border">{main.map(row)}</ul>
            )}
            {context.length > 0 &&
                quiet(
                    context.length === 1
                        ? "1 name passed in by the build, nothing to pin"
                        : `${context.length} names passed in by the build, nothing to pin`,
                    context,
                )}
            {dev.length > 0 &&
                quiet(
                    <span>
                        <span className="text-text-primary font-medium">
                            Development and test files
                        </span>
                        {`: ${devPlaces} ${devPlaces === 1 ? "place" : "places"} in development or test files, not in Fix first`}
                    </span>,
                    dev,
                )}
            {due.length > 0 && (
                <p className="text-text-secondary text-xs">
                    {due.length === 1
                        ? "1 accepted place passed its review date and is"
                        : `${due.length} accepted places passed their review date and are`}{" "}
                    back in the list: decide again.
                </p>
            )}
            {decide && (
                <NeedsReview
                    items={view.needsReview}
                    onAccept={
                        decideMany ??
                        (async (keys, reason, until) => {
                            for (const k of keys)
                                if (!(await decide(k, reason, until)))
                                    return false;
                            return true;
                        })
                    }
                    onUndo={(key, reason) =>
                        revoke?.(key, reason) ?? Promise.resolve(false)
                    }
                />
            )}
            {accepted.length > 0 && (
                <details className="group/accepted rounded-lg border">
                    <summary className="text-text-secondary flex cursor-pointer items-center gap-2 px-3 py-2 text-xs">
                        <ChevronRight className="size-3.5 transition-transform group-open/accepted:rotate-90" />
                        {accepted.length === 1
                            ? "1 place accepted until its review date"
                            : `${accepted.length} places accepted until their review date`}
                    </summary>
                    <ul className="divide-y border-t text-xs">
                        {accepted.map(({ mark: m, label }) => (
                            <li
                                key={m.key}
                                className="flex items-start justify-between gap-3 px-3 py-2">
                                <span className="space-y-1">
                                    <span className="font-medium">{label}</span>
                                    <span className="text-text-secondary block">
                                        {m.by
                                            ? "accepted by " + m.by
                                            : "accepted"}
                                        {m.until
                                            ? " until " + m.until.slice(0, 10)
                                            : ""}
                                        {": " + m.reason}
                                    </span>
                                    {history && historyKey && (
                                        <DecisionHistory
                                            queryKey={[...historyKey, m.key]}
                                            load={() => history(m.key)}
                                        />
                                    )}
                                </span>
                                {revoke && (
                                    <RevokeAccepted
                                        onRevoke={(reason) =>
                                            revoke(m.key, reason)
                                        }
                                    />
                                )}
                            </li>
                        ))}
                    </ul>
                </details>
            )}
        </section>
    );
}

/**
 * Images that are not pinned to a digest, moving ones first, each with
 * the lines that use it and how to pin it. Read from the inventory only; no
 * registry is called.
 */
export function ImageChecks({
    sources,
    focus,
}: {
    sources: Sources;
    focus?: string;
}) {
    const images = sources.reduce(
        (n, s) => n + s.resources.filter((r) => r.kind === "image").length,
        0,
    );
    if (!images) return null;
    const issues = imageIssues(sources);
    const real = issues.filter(
        (i) => i.group !== "dev" && !isBuildContextIssue(i),
    ).length;
    return (
        <ChecksSection
            title="Images"
            why="An image not pinned to a digest can change without a commit: the same Dockerfile, Compose file or manifest runs something else, and a compromised tag reaches production."
            count={real + " not pinned to a digest"}
            clean="All pinned to a digest"
            issues={issues}
            focus={focus}
        />
    );
}

/**
 * What the repository lets its AI agents do: CI jobs that hand text anyone
 * can write to an agent, hooks, MCP servers and hidden instructions. Always
 * shown, with how many agent files were read, so no risks found is never
 * said without the numbers it holds for.
 */
export function AgentChecks({
    sources,
    focus,
}: {
    sources: Sources;
    focus?: string;
}) {
    const issues = agentIssues(sources);
    const coverage = agentCoverageText(sources);
    const notes = [coverage.line, ...coverage.notes];
    if (!issues.length && !coverage.none)
        notes.push(
            "No risks found in what was read." +
                (coverage.caveat ? " " + coverage.caveat : ""),
        );
    return (
        <ChecksSection
            title="AI agents and CI workflows"
            why="Files that tell an AI agent or a CI job what to run and what to trust. Anyone who can write them, or a comment, branch or fork they read, can steer them. Kodus reads these files and never runs them."
            count={issues.length + (issues.length === 1 ? " issue" : " issues")}
            clean={coverage.none ? "No agent files" : "None found"}
            issues={issues}
            focus={focus}
            notes={notes}
        />
    );
}

/**
 * Credentials written anywhere in the repository, found by their published
 * shapes. Only the kind and the line are kept, never the value. Shown only
 * when the scan found something.
 */
export function SecretChecks({
    sources,
    focus,
    live,
}: {
    sources: Sources;
    focus?: string;
    /** What the scan could say about AWS keys: see liveCheckOf. */
    live?: LiveCheck;
}) {
    const issues = secretIssues(sources, live);
    const unread = sources.some((s) => s.secretsUnread);
    if (!issues.length && !unread) return null;
    // Counts are of the places still shown, not the ones accepted.
    const { marks } = useContext(Accepted);
    const shown = acceptedView(issues, marks).issues;
    const places = shown.reduce((n, i) => n + i.resources.length, 0);
    const samples =
        shown.find((i) => i.key === "secret:repository-secret-sample")
            ?.resources.length ?? 0;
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
                samples
                    ? `${places - samples} to fix, ${samples} ${samples === 1 ? "looks like a development or sample value" : "look like development or sample values"}${more ? " (more not listed)" : ""}`
                    : places +
                      (more ? "+" : "") +
                      (places === 1 && !more ? " place" : " places")
            }
            clean={unread ? "Not fully read" : ""}
            issues={issues}
            focus={focus}
            notes={
                unread
                    ? [
                          places
                              ? "The credential search did not finish. Places listed are the ones found before it stopped. Search the repository for the rest."
                              : "The credential search did not finish, so no places are listed. Search the repository for credentials.",
                      ]
                    : undefined
            }
        />
    );
}

/**
 * Credential files the repository commits, listed by name. Kodus never
 * opens them. Shown only when the scan found one.
 */
export function SensitiveChecks({
    sources,
    focus,
}: {
    sources: Sources;
    focus?: string;
}) {
    const issues = sensitiveIssues(sources);
    if (!issues.length) return null;
    const real = issues
        .filter((i) => i.group !== "dev")
        .reduce((n, i) => n + i.resources.length, 0);
    const more = sources.some((s) => s.sensitiveFilesMore);
    return (
        <ChecksSection
            title="Credential files committed"
            why={
                "Files named like a credential store, such as Terraform state, a kubeconfig or a cloud key file, are in the repository and in its Git history. Kodus listed the names only. It did not read these files." +
                (more
                    ? " The repository has more of them than the list holds."
                    : "")
            }
            count={real + (more ? "+" : "") + (real === 1 ? " file" : " files")}
            clean=""
            issues={issues}
            focus={focus}
        />
    );
}

/**
 * How the repository runs its containers: privileged or root containers,
 * host mounts and namespaces, capabilities, missing limits, and builds that
 * fetch code without checking it. Shown only when the scan found something.
 */
export function ContainerChecks({
    sources,
    focus,
}: {
    sources: Sources;
    focus?: string;
}) {
    const issues = containerIssues(sources);
    if (!issues.length) return null;
    const real = issues.filter((i) => i.group !== "dev").length;
    return (
        <ChecksSection
            title="Containers"
            why="How your Dockerfiles, Compose files and Kubernetes manifests run containers. A container with too much access turns one bug in the app into control of the host. Kodus reads these files and never builds or applies them."
            count={real + (real === 1 ? " issue" : " issues")}
            clean=""
            issues={issues}
            focus={focus}
        />
    );
}

export function TerraformChecks({
    sources,
    focus,
}: {
    sources: Sources;
    focus?: string;
}) {
    const issues = terraformIssues(sources);
    if (!issues.length) return null;
    return (
        <ChecksSection
            title="Terraform"
            why="How your Terraform sets up the cloud: open admin ports, public storage and databases, missing encryption, policies that allow everything. Kodus reads the files and never plans or applies them."
            count={issues.length + (issues.length === 1 ? " issue" : " issues")}
            clean=""
            issues={issues}
            focus={focus}
        />
    );
}
