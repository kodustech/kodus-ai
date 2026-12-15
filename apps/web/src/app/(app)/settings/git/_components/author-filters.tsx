"use client";

import type { ComponentProps } from "react";
import { useQuery } from "@tanstack/react-query";
import {
    getOrganizationMembers,
    MEMBERS_UNAVAILABLE,
} from "src/features/ee/subscription/_services/billing/members";

import { IgnoredUsersCard } from "./ignored-users-card";
import { inBatches } from "./in-batches";

type CardProps = ComponentProps<typeof IgnoredUsersCard>;
type Connection = Pick<
    CardProps,
    "connectionId" | "connectionName" | "platformName"
>;

const toMemberOptions = (
    raw: Awaited<ReturnType<typeof getOrganizationMembers>>,
) =>
    raw.status === "ok"
        ? raw.members.map((member) => {
              const normalizedName =
                  member.name?.trim() ||
                  member.displayName?.trim() ||
                  member.username?.trim() ||
                  member.login?.trim() ||
                  "Unknown member";

              return { id: member.id.toString(), name: normalizedName };
          })
        : null;

// Radix mounts this subtree only when the author tab is selected.
export function AuthorFilters({
    teamId,
    connections,
    config,
}: {
    teamId: string;
    connections: Connection[];
    config: CardProps["autoLicenseAssignmentConfig"];
}) {
    const ids = connections.map((c) => c.connectionId);
    const { data, isPending } = useQuery({
        queryKey: ["git-author-options", teamId, ids],
        queryFn: () =>
            inBatches(ids, async (connectionId) => {
                const result = await getOrganizationMembers({
                    teamId,
                    connectionId,
                }).catch(() => MEMBERS_UNAVAILABLE);
                return toMemberOptions(result);
            }),
        enabled: connections.length > 0,
        retry: false,
        staleTime: 60_000,
        refetchOnWindowFocus: false,
    });
    if (!connections.length)
        return (
            <IgnoredUsersCard
                organizationMembers={[]}
                autoLicenseAssignmentConfig={config}
            />
        );
    if (isPending) return <p role="status">Loading PR authors…</p>;
    return connections.map((connection, index) => (
        <div key={connection.connectionId ?? "default"}>
            {!data?.[index] && (
                <p role="alert">
                    Could not load PR authors
                    {connection.connectionName
                        ? " for " + connection.connectionName
                        : ""}
                    .
                </p>
            )}
            <IgnoredUsersCard
                {...connection}
                organizationMembers={data?.[index] ?? []}
                autoLicenseAssignmentConfig={config}
            />
        </div>
    ));
}
