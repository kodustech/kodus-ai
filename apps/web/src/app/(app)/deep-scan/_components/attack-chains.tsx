"use client";

import { useState } from "react";
import { Badge } from "@components/ui/badge";
import { Button } from "@components/ui/button";
import type { SecurityScan } from "@services/security-scans/types";
import { Copy, Route } from "lucide-react";
import { ClipboardHelpers } from "src/core/utils/clipboard";

type Chain = NonNullable<
    NonNullable<SecurityScan["applicationReport"]>["attackChains"]
>[number];

const KIND: Record<Chain["evidence"][number]["kind"], string> = {
    cloud: "Cloud",
    code: "Code",
    secret: "Credential",
    agent: "AI agent",
    access: "Protection",
};

/** What a developer's coding agent needs to break one chain. */
export function chainPrompt(chain: Chain): string {
    return [
        `Fix this attack chain in the repository: ${chain.title}`,
        `How it works: ${chain.story}`,
        "What it links:",
        ...chain.evidence.map(
            (e) =>
                `- ${KIND[e.kind]}: ${e.label}${e.place ? " (" + e.place + ")" : ""}`,
        ),
        `What was confirmed in the code: ${chain.rationale}`,
        `The change that breaks it: ${chain.breakingFix}${chain.fixFile ? " (" + chain.fixFile + ")" : ""}`,
        "Make that change first and keep the behavior users rely on. If a credential is involved, it must be revoked at the provider too: say so instead of only deleting it from the file.",
    ].join("\n");
}

/**
 * Attacks that combine what the scan saw in the code, the cloud account,
 * the credentials and the agent files. Each was proposed by the review and
 * kept only when an independent agent confirmed every link in the code.
 */
export function AttackChains({
    chains,
    unchecked = [],
    skipped,
}: {
    chains: Chain[];
    /** Titles of the ones nobody could confirm or rule out. */
    unchecked?: string[];
    /** Nobody looked for combinations, and why. */
    skipped?: "budget" | "failed";
}) {
    const [copied, setCopied] = useState<number>();
    if (!chains.length && !unchecked.length && !skipped) return null;
    const copy = async (n: number) => {
        await ClipboardHelpers.copyTextToClipboard(chainPrompt(chains[n]));
        setCopied(n);
    };
    return (
        <section
            aria-label="Attack chains"
            className="bg-card-lv2/70 space-y-3 rounded-xl p-4 text-sm">
            <h3 className="text-primary-light flex items-center gap-2 text-xs font-semibold">
                <Route aria-hidden className="size-4" />
                Attack chains
            </h3>
            {chains.length > 0 && (
                <p className="text-text-secondary text-xs">
                    Problems that are worse together. Each one was checked link
                    by link in the code by a second reviewer.
                </p>
            )}
            <ol className="space-y-4">
                {chains.map((c, n) => (
                    <li key={n} className="space-y-1.5">
                        <div className="flex items-start justify-between gap-3">
                            <p className="font-medium">
                                {n + 1}. {c.title}
                            </p>
                            <div className="flex shrink-0 items-center gap-2">
                                <Badge variant="helper">{c.severity}</Badge>
                                <Button
                                    size="xs"
                                    variant="helper"
                                    leftIcon={<Copy />}
                                    onClick={() => copy(n)}>
                                    {copied === n ? "Copied" : "Copy prompt"}
                                </Button>
                            </div>
                        </div>
                        <p className="text-text-secondary text-xs leading-5">
                            {c.story}
                        </p>
                        <ul className="space-y-0.5 text-xs">
                            {c.evidence.map((e) => (
                                <li key={e.id}>
                                    <span className="font-medium">
                                        {KIND[e.kind]}:{" "}
                                    </span>
                                    {e.label}
                                    {e.place && (
                                        <span className="text-text-secondary">
                                            {" "}
                                            · {e.place}
                                        </span>
                                    )}
                                </li>
                            ))}
                        </ul>
                        <p className="text-xs leading-5">
                            <span className="font-medium">Impact: </span>
                            {c.impact}
                        </p>
                        <p className="text-xs leading-5">
                            <span className="font-medium">
                                Breaks the chain:{" "}
                            </span>
                            {c.breakingFix}
                            {c.fixFile && (
                                <span className="text-text-secondary">
                                    {" "}
                                    · {c.fixFile}
                                </span>
                            )}
                        </p>
                        <p className="text-text-secondary text-xs leading-5">
                            <span className="font-medium">Confirmed: </span>
                            {c.rationale}
                        </p>
                    </li>
                ))}
            </ol>
            {skipped && (
                <p role="status" className="text-xs">
                    {skipped === "budget"
                        ? "Not checked: the scan stopped at its spending limit before looking for issues an attacker could combine. Run the scan again to continue from where it stopped."
                        : "Not checked: something failed while looking for issues an attacker could combine. Scan again to check."}
                </p>
            )}
            {unchecked.length > 0 && (
                <div className="space-y-1 text-xs">
                    <p>
                        Not checked: Kodus suspected{" "}
                        {unchecked.length === 1
                            ? "this combination"
                            : "these combinations"}{" "}
                        and could not tell if an attacker can use{" "}
                        {unchecked.length === 1 ? "it" : "them"}. Scan again to
                        check.
                    </p>
                    <ul className="text-text-secondary list-disc pl-4">
                        {unchecked.map((title) => (
                            <li key={title}>{title}</li>
                        ))}
                    </ul>
                </div>
            )}
        </section>
    );
}
