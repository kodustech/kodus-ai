"use client";

import Link from "next/link";
import { isTransient } from "@services/security-scans/cloud-sign-in";
import { accountCut, accountState } from "@services/security-scans/read-gaps";
import type { SecurityScan } from "@services/security-scans/types";

import { moduleNames } from "../../settings/plugins/_components/cloud-account-check";
import { SignInFailure } from "../../settings/plugins/_components/sign-in-failure";

type Account = NonNullable<
    NonNullable<SecurityScan["applicationReport"]>["accounts"]
>[number];

const STATUS = {
    read: { label: "Checked", tone: "success" },
    partial: { label: "Partly checked", tone: "warning" },
    failed: { label: "Not checked", tone: "danger" },
} as const;
const TONE = {
    success: { dot: "bg-success", text: "text-success" },
    warning: { dot: "bg-warning", text: "text-warning" },
    danger: { dot: "bg-danger", text: "text-danger" },
} as const;

const names = (modules: string[]) =>
    modules.map((m) => moduleNames[m as keyof typeof moduleNames] ?? m);

const ACCESS_PART = {
    roles: "roles",
    people: "IAM users",
    alarms: "CloudTrail and GuardDuty",
} as const;

/** What of a module that was read did not answer: regions, then parts. */
function unanswered({ coverage }: Account) {
    return {
        regions: [
            ...new Set([
                ...(coverage?.instances?.notRead ?? []),
                ...(coverage?.network?.notRead ?? []),
            ]),
        ].sort(),
        parts: (coverage?.access?.notRead ?? []).map((p) => ACCESS_PART[p]),
    };
}

/** What was read and what was not, by module name, then the bucket count. */
export function readText(account: Account) {
    const entries = Object.entries(account.modules ?? {});
    const state = accountState(account);
    // A refused sign-in read nothing: every module the connection asked for is not read.
    if (
        state === "failed" &&
        (account.stage || account.signedWith || !entries.length)
    ) {
        const unread = names(account.enabled ?? []);
        const region = account.coverage?.region;
        return [
            unread.length
                ? `Not read: ${unread.join(", ")}.${account.stage || account.signedWith ? " The sign-in failed." : ""}`
                : "Nothing was read from this account.",
            region && `Region: ${region}.`,
        ]
            .filter(Boolean)
            .join(" ");
    }
    const group = (value: string) =>
        names(entries.filter(([, v]) => v === value).map(([k]) => k));
    const read = group("read");
    const denied = group("denied");
    const failed = group("failed");
    const { region, buckets, threats } = account.coverage ?? {};
    const { regions, parts } = unanswered(account);
    const more = names(
        (["instances", "activity", "network", "access"] as const).filter(
            (m) => account.coverage?.[m]?.capped,
        ),
    );
    const asked = entries.filter(([, v]) => v !== "off").length;
    return [
        read.length && `Read: ${read.join(", ")}.`,
        denied.length && `Not granted: ${denied.join(", ")}.`,
        failed.length && `Failed: ${failed.join(", ")} (run the scan again).`,
        account.modules?.posture === "off" &&
            account.enabled?.includes("posture") &&
            "Storage settings were left out: include Infrastructure in the scan, and they are compared with the buckets your Terraform declares.",
        regions.length &&
            `No full answer from ${regions.length === 1 ? "region" : "regions"} ${regions.join(", ")}.`,
        parts.length && `No answer for ${parts.join(", ")}.`,
        more.length && `Too large to read to the end: ${more.join(", ")}.`,
        buckets && `${buckets.read} of ${buckets.total} buckets read.`,
        // Never clean for a module that was not read.
        account.total === 0 &&
            read.length > 0 &&
            read.length < asked &&
            `No findings in the modules that were read (${read.length} of ${asked}).`,
        threats &&
            threats.source !== "none" &&
            `Security alerts from ${threats.source}${threats.filter ? `: ${threats.filter}` : ""}${threats.capped ? "; there are more alerts than the scan reads" : ""}${threats.incomplete ? ", not read to the end (the service did not answer)" : ""}.`,
        region && `Region: ${region}.`,
    ]
        .filter(Boolean)
        .join(" ");
}

/** One cause and one action; a scan stored before causes were kept says so. */
export function causeText(account: Account) {
    if (account.cause) {
        return (
            <SignInFailure
                cause={account.cause}
                error={account.error}
                stage={account.stage}
                detail={account.detail}
                signedWith={account.signedWith}
            />
        );
    }
    if (accountState(account) === "failed")
        return "The scan did not record why. Use Test connection to see why.";
    const { regions, parts } = unanswered(account);
    if (
        account.status === "partial" &&
        (regions.length || parts.length) &&
        !Object.values(account.modules ?? {}).some(
            (m) => m === "denied" || m === "failed",
        )
    )
        return "Run the scan again: part of the account did not answer.";
    if (account.status === "partial" && account.modules)
        return "Test the connection; if it says not granted, edit it and deploy the setup it gives as an update.";
    return "";
}

/**
 * One row per cloud account of a scan: name, status, what was read, why not,
 * and the one thing to do. Account data: the caller shows it to plugin
 * managers only.
 */
export function CloudAccountRows({ accounts }: { accounts?: Account[] }) {
    if (!accounts?.length) return null;
    return (
        <ul
            aria-label="Cloud accounts in this scan"
            className="bg-card-lv1 border-card-lv3/60 divide-card-lv3/60 divide-y overflow-hidden rounded-xl border text-sm">
            {accounts.map((a) => {
                const state = accountState(a);
                const status =
                    STATUS[
                        state === "read" && accountCut(a) ? "partial" : state
                    ];
                const tone =
                    TONE[a.cause === "cancelled" ? "warning" : status.tone];
                const cause = causeText(a);
                // Transient causes retry; Kodus-side ones are for whoever runs Kodus.
                const retry =
                    !!a.cause &&
                    (isTransient(a.cause) || a.cause === "kodus-address");
                return (
                    <li
                        key={a.connectionId}
                        className="grid gap-x-4 gap-y-1 px-4 py-3 md:grid-cols-[minmax(8rem,1fr)_8rem_minmax(0,3fr)]">
                        <span className="font-medium">{a.name}</span>
                        <span
                            className={`flex items-center gap-2 text-xs ${tone.text}`}>
                            <span
                                aria-hidden
                                className={`size-1.5 shrink-0 rounded-full ${tone.dot}`}
                            />
                            {status.label}
                        </span>
                        <div className="text-text-secondary space-y-1 text-xs">
                            <span className="block">{readText(a)}</span>
                            {cause && <div>{cause}</div>}
                            {state !== "read" && !retry && (
                                <Link
                                    href="/settings/plugins#cloud"
                                    className="text-primary-light block font-medium hover:underline">
                                    Open the connection
                                </Link>
                            )}
                        </div>
                    </li>
                );
            })}
        </ul>
    );
}
