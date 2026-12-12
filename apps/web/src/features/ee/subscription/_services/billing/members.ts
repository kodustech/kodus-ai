import { authorizedFetch } from "@services/fetch";
import { pathToApiUrl } from "src/core/utils/helpers";

type OrganizationMember = {
    id: string | number;
    name?: string | null;
    login?: string | null;
    username?: string | null;
    displayName?: string | null;
    /** Absent on responses from an API older than the bot-aware member list. */
    type?: "user" | "bot";
};

/**
 * `complete` is true only when the platform answered in full. Anyone missing
 * from an incomplete list may still be in the organization.
 */
export type OrganizationMemberListResult =
    | {
          status: "ok";
          complete: boolean;
          members: Array<OrganizationMember>;
          /** Seat holders checked with the provider and not found. */
          absentSeatHolderIds?: Array<string>;
      }
    | { status: "unavailable"; members: [] };

/**
 * Use as the fallback whenever the member list can't be fetched. Never treat an
 * `unavailable` result as "the organization is empty" — that is what made a
 * failed lookup look like everyone had left the git org.
 */
export const MEMBERS_UNAVAILABLE: OrganizationMemberListResult = {
    status: "unavailable",
    members: [],
};

/**
 * Tolerates older response shapes so a rolling deploy where the web app is
 * ahead of the API does not report every member as removed from the org. A
 * response without `complete` is never read as complete.
 */
const toMemberListResult = (
    response: unknown,
): OrganizationMemberListResult => {
    if (Array.isArray(response)) {
        return response.length > 0
            ? {
                  status: "ok",
                  complete: false,
                  members: response as Array<OrganizationMember>,
              }
            : { status: "unavailable", members: [] };
    }

    const result = response as
        | {
              status?: string;
              complete?: unknown;
              members?: unknown;
              absentSeatHolderIds?: unknown;
          }
        | undefined;

    if (result?.status === "ok" && Array.isArray(result.members)) {
        return {
            status: "ok",
            complete: result.complete === true,
            members: result.members as Array<OrganizationMember>,
            ...(Array.isArray(result.absentSeatHolderIds) && {
                absentSeatHolderIds: result.absentSeatHolderIds.map(String),
            }),
        };
    }

    return { status: "unavailable", members: [] };
};

export const getOrganizationMembers = async (params: {
    teamId: string;
    connectionId?: string;
}) => {
    const response = await authorizedFetch<unknown>(
        pathToApiUrl("/code-management/organization-members"),
        {
            params: {
                teamId: params.teamId,
                connectionId: params.connectionId,
            },
        },
    );

    return toMemberListResult(response);
};

/** git id → stored name; ids that never opened a PR are absent. */
export const getOrganizationMemberLabels = async (params: {
    teamId: string;
    ids: Array<string>;
}): Promise<Record<string, string>> => {
    if (params.ids.length === 0) return {};

    const response = await authorizedFetch<unknown>(
        pathToApiUrl("/code-management/organization-members/labels"),
        {
            params: { teamId: params.teamId, ids: params.ids.join(",") },
        },
    );

    return response && typeof response === "object" && !Array.isArray(response)
        ? (response as Record<string, string>)
        : {};
};

export const refreshOrganizationMembers = async (params: {
    teamId: string;
    connectionId?: string;
}) => {
    const response = await authorizedFetch<unknown>(
        pathToApiUrl("/code-management/organization-members/refresh"),
        {
            method: "POST",
            params: {
                teamId: params.teamId,
                connectionId: params.connectionId,
            },
        },
    );

    return toMemberListResult(response);
};
