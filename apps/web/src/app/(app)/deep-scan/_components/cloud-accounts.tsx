"use client";

import Link from "next/link";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { providers, useCloudConnections } from "@services/security-scans/cloud";
import { Cloud } from "lucide-react";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";

import { AccountCheckPanel } from "../../settings/plugins/_components/cloud-account-check";

/**
 * The team's connected cloud accounts and their account checks: direct reads
 * of the account (no LLM), so this works without an AI provider. Reading and
 * running checks need the same permission as managing the connections.
 */
export function CloudAccounts() {
    const { teamId } = useSelectedTeamId();
    const manage = usePermission(Action.Update, ResourceType.PluginSettings);
    const { data, isLoading } = useCloudConnections(
        manage ? teamId : undefined,
    );
    if (!manage || !teamId || isLoading) return null;
    const verified = (data ?? []).filter((c) => c.verified);
    if (!verified.length)
        return (
            <div className="text-text-secondary flex flex-col items-center gap-2 rounded-xl border border-dashed p-10 text-center text-sm">
                <Cloud className="size-6" aria-hidden />
                {data?.length
                    ? "Finish connecting your cloud account to check it here."
                    : "No cloud account connected."}
                <Link
                    href="/settings/plugins#cloud"
                    className="text-primary-light font-medium hover:underline">
                    {data?.length
                        ? "Open the connection"
                        : "Connect a cloud account"}
                </Link>
            </div>
        );
    return (
        <div className="space-y-4">
            <h2 className="text-base font-semibold">Team cloud accounts</h2>
            {verified.map((c) => (
                <section
                    key={c.id}
                    aria-label={c.name}
                    className="bg-card-lv1 space-y-3 rounded-xl border p-4 text-sm">
                    <header className="flex flex-wrap items-baseline justify-between gap-2">
                        <h3 className="font-semibold">
                            {c.name}{" "}
                            <span className="text-text-secondary text-xs font-normal">
                                {providers[c.provider] ?? c.provider}
                                {c.target ? " · " + c.target : ""}
                            </span>
                        </h3>
                        <Link
                            href="/settings/plugins#cloud"
                            className="text-text-secondary text-xs hover:underline">
                            Manage
                        </Link>
                    </header>
                    <AccountCheckPanel teamId={teamId} connection={c} />
                </section>
            ))}
        </div>
    );
}
