"use client";

import { useState } from "react";
import { Badge } from "@components/ui/badge";
import { Button } from "@components/ui/button";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import {
    providers,
    useCloudConnections,
    type Connection,
    type Provider,
} from "@services/security-scans/cloud";
import { Check, ChevronRight, CircleAlert, Clock, Plus } from "lucide-react";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";

import { moduleNames } from "./cloud-account-check";
import { CloudMark } from "./cloud-mark";
import { SetupSheet, type Panel } from "./cloud-setup-sheet";

const hints = {
    aws: "Storage, access, security alerts and leaked keys",
    gcp: "Storage and access",
    azure: "Storage",
};
const requirements: Record<Provider, string> = {
    aws: "Enter your AWS account ID and region, then paste one command in the AWS terminal.",
    gcp: "Enter your Google Cloud project ID and number, then paste one command in the Google Cloud terminal.",
    azure: "Enter your tenant, subscription and resource group. Deploy the generated template in Azure and paste the client ID from Outputs.",
};
export function CloudPlugins() {
    const { teamId } = useSelectedTeamId();
    const manage = usePermission(Action.Update, ResourceType.PluginSettings);
    return (
        <section className="space-y-5">
            <div>
                <h2 className="text-base font-semibold">Cloud connections</h2>
                <p className="text-text-secondary mt-1 text-sm">
                    Connect each account once. Every deep scan of this team can
                    read it, and never changes it.
                </p>
            </div>
            {teamId ? (
                <Connections key={teamId} teamId={teamId} manage={manage} />
            ) : (
                <p role="status">Loading…</p>
            )}
        </section>
    );
}
function Connections({ teamId, manage }: { teamId: string; manage: boolean }) {
    const {
        data = [],
        isError,
        isLoading,
        refetch,
    } = useCloudConnections(teamId);
    const [expanded, setExpanded] = useState<Provider>();
    const [panel, setPanel] = useState<Panel>();
    return (
        <>
            <div className="bg-card-lv1 divide-y overflow-hidden rounded-xl border">
                {(Object.keys(providers) as Provider[]).map((provider) => {
                    const items = data.filter((c) => c.provider === provider);
                    return (
                        <div key={provider} className="px-4 py-4 sm:px-5">
                            <div className="flex items-center gap-3 sm:gap-4">
                                <CloudMark provider={provider} />
                                <div className="min-w-0 flex-1">
                                    <h3 className="text-sm font-medium">
                                        {providers[provider]}
                                    </h3>
                                    <p className="text-text-secondary mt-0.5 text-xs leading-5 sm:text-sm">
                                        {hints[provider]}
                                    </p>
                                </div>
                                {!manage ? (
                                    <button
                                        type="button"
                                        className="text-text-secondary hover:text-text-primary flex shrink-0 items-center gap-1 py-2 text-xs font-medium sm:text-sm"
                                        aria-expanded={expanded === provider}
                                        aria-controls={"setup-" + provider}
                                        aria-label={
                                            providers[provider] +
                                            " setup requirements"
                                        }
                                        onClick={() =>
                                            setExpanded(
                                                expanded === provider
                                                    ? undefined
                                                    : provider,
                                            )
                                        }>
                                        Setup
                                        <span className="hidden sm:inline">
                                            requirements
                                        </span>
                                        <ChevronRight
                                            aria-hidden
                                            className={
                                                expanded === provider
                                                    ? "size-4 rotate-90"
                                                    : "size-4"
                                            }
                                        />
                                    </button>
                                ) : (
                                    manage && (
                                        <Button
                                            size="sm"
                                            variant="helper"
                                            disabled={isLoading || isError}
                                            onClick={() =>
                                                setPanel({ provider })
                                            }
                                            aria-label={
                                                (items.length
                                                    ? "Add environment to "
                                                    : "Connect ") +
                                                providers[provider]
                                            }
                                            leftIcon={
                                                items.length ? (
                                                    <Plus />
                                                ) : undefined
                                            }>
                                            {items.length ? "Add" : "Connect"}
                                        </Button>
                                    )
                                )}
                            </div>
                            {!manage && (
                                <p
                                    id={"setup-" + provider}
                                    hidden={expanded !== provider}
                                    className="text-text-secondary mt-3 max-w-2xl text-sm leading-6 sm:ml-14">
                                    {requirements[provider]}
                                </p>
                            )}
                            {items.length > 0 && (
                                <div className="bg-background/50 mt-3 divide-y rounded-lg px-3 sm:ml-14">
                                    {items.map((c) => (
                                        <div
                                            className="flex items-center gap-3 py-3 text-sm"
                                            key={c.id}>
                                            <div className="min-w-0 flex-1">
                                                <div className="flex flex-wrap items-center gap-2">
                                                    <span className="truncate font-medium">
                                                        {c.name}
                                                    </span>
                                                    <ConnectionStatus
                                                        connection={c}
                                                    />
                                                </div>
                                                {c.verified &&
                                                    c.signInFailedAt && (
                                                        <p className="mt-0.5 text-xs">
                                                            {`Kodus could not sign in on ${new Date(c.signInFailedAt).toLocaleString()}, so it read nothing then. `}
                                                            {manage
                                                                ? "Open Manage and test the connection to see why."
                                                                : "Ask a team admin to test the connection."}
                                                        </p>
                                                    )}
                                                <p className="text-text-secondary mt-0.5 truncate text-xs">
                                                    {[
                                                        c.target,
                                                        c.modules?.length
                                                            ? c.modules
                                                                  .map(
                                                                      (m) =>
                                                                          moduleNames[
                                                                              m
                                                                          ] +
                                                                          (c.verified &&
                                                                          !c.signInFailedAt &&
                                                                          c
                                                                              .active?.[
                                                                              m
                                                                          ] ===
                                                                              false
                                                                              ? " (not granted)"
                                                                              : ""),
                                                                  )
                                                                  .join(", ")
                                                            : undefined,
                                                        c.waiting?.length
                                                            ? c.waiting
                                                                  .map(
                                                                      (m) =>
                                                                          moduleNames[
                                                                              m as keyof typeof moduleNames
                                                                          ] ??
                                                                          m[0].toUpperCase() +
                                                                              m.slice(
                                                                                  1,
                                                                              ),
                                                                  )
                                                                  .join(", ") +
                                                              " waiting for the stack update"
                                                            : undefined,
                                                        c.iac?.kind ===
                                                        "terraform"
                                                            ? "Terraform in " +
                                                              c.iac.repositories
                                                                  .length +
                                                              (c.iac
                                                                  .repositories
                                                                  .length === 1
                                                                  ? " repository"
                                                                  : " repositories")
                                                            : undefined,
                                                        c.count
                                                            ? c.count +
                                                              (c.count === 1
                                                                  ? " listed resource"
                                                                  : " listed resources")
                                                            : c.provider ===
                                                                "aws"
                                                              ? "Reads every bucket in the account"
                                                              : "Reads the storage your repositories declare in Terraform",
                                                    ]
                                                        .filter(Boolean)
                                                        .join(" · ")}
                                                </p>
                                            </div>
                                            {manage && (
                                                <Button
                                                    className="text-text-secondary px-1"
                                                    variant="cancel"
                                                    size="sm"
                                                    rightIcon={<ChevronRight />}
                                                    onClick={() =>
                                                        setPanel({
                                                            provider,
                                                            connection: c,
                                                        })
                                                    }>
                                                    Manage
                                                </Button>
                                            )}
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                    );
                })}
            </div>
            {isError && (
                <p role="alert">
                    Could not load connections. Check your access and Deep Scan
                    availability.
                </p>
            )}
            {panel && (
                <SetupSheet
                    {...panel}
                    // The latest saved state, so a second edit starts from it.
                    connection={
                        panel.connection &&
                        (data.find((c) => c.id === panel.connection?.id) ??
                            panel.connection)
                    }
                    teamId={teamId}
                    close={() => setPanel(undefined)}
                    refresh={async () => {
                        await refetch();
                    }}
                />
            )}
        </>
    );
}

/** Whether Deep Scan can use the connection, and what is left to do if not. */
function ConnectionStatus({ connection: c }: { connection: Connection }) {
    // Read once: the badge counts hours, and the list refetches on every change.
    const [now] = useState(Date.now);
    if (c.verified === undefined) return null;
    if (c.verified && c.signInFailedAt)
        return (
            <Badge
                variant="tertiary"
                leftIcon={<CircleAlert />}
                className="bg-warning/10! text-warning! pointer-events-none">
                Sign-in failed
            </Badge>
        );
    if (c.verified)
        return (
            <Badge
                variant="tertiary"
                leftIcon={<Check />}
                title={
                    c.verifiedAt
                        ? "Verified " + new Date(c.verifiedAt).toLocaleString()
                        : undefined
                }
                className="bg-success/15! text-success! pointer-events-none">
                Connected
            </Badge>
        );
    const hours = c.expiresAt
        ? Math.max(1, Math.ceil((Date.parse(c.expiresAt) - now) / 3_600_000))
        : undefined;
    return (
        <Badge
            variant="tertiary"
            leftIcon={<Clock />}
            className="bg-warning/10! text-warning! pointer-events-none">
            {"Waiting for deployment" +
                (hours ? " · expires in " + hours + "h" : "")}
        </Badge>
    );
}
