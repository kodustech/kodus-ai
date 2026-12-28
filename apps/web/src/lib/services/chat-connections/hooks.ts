import {
    useMutation,
    useQuery,
    useQueryClient,
    type QueryClient,
} from "@tanstack/react-query";
import { axiosAuthorized } from "src/core/utils/axios";
import { pathToApiUrl } from "src/core/utils/helpers";

import { peopleKey } from "./people";
import type { ChatPlatform } from "./platforms";

export interface ChatConnection {
    /** Whether this install has an application of the platform set up. */
    available: boolean;
    /** Where to create one. */
    setUpUrl: string;
    /** The address to register in it. */
    redirectUri: string;
    workspace: { id: string; name: string } | null;
    account: { name: string; matchedByEmail: boolean } | null;
    /** Whether members can connect their account by signing in there. */
    signIn: boolean;
}

export interface FinishedConnection {
    connected: "workspace" | "account";
    accountName: string;
    workspaceName?: string;
}

const key = (platform: ChatPlatform, teamId?: string) => [
    "chat-connection",
    platform,
    teamId,
];

/** Who is who also comes from what is connected. */
const refresh = (
    queryClient: QueryClient,
    platform: ChatPlatform,
    teamId: string,
) =>
    Promise.all([
        queryClient.invalidateQueries({ queryKey: key(platform, teamId) }),
        queryClient.invalidateQueries({ queryKey: peopleKey(teamId) }),
    ]);

// Each of these works once: read again, it would fail.
const ONCE = {
    retry: false,
    retryOnMount: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
} as const;

const post = async <T>(platform: ChatPlatform, path: string, body: object) => {
    const { data } = await axiosAuthorized.post<{ data: T }>(
        pathToApiUrl(`/chat/${platform}${path}`),
        body,
    );
    return data;
};

export const useChatConnection = (platform: ChatPlatform, teamId: string) =>
    useQuery<ChatConnection, Error>({
        queryKey: key(platform, teamId),
        enabled: Boolean(teamId),
        queryFn: async () => {
            const { data } = await axiosAuthorized.fetcher<{
                data: ChatConnection;
            }>(pathToApiUrl(`/chat/${platform}`), { params: { teamId } });
            return data;
        },
    });

/**
 * Starts connecting and leaves for the platform. Stays here, already
 * connected, when there is nothing to choose there: false.
 */
export const useConnectChat = (platform: ChatPlatform, teamId: string) => {
    const queryClient = useQueryClient();
    return useMutation<boolean, Error, "workspace" | "account">({
        mutationFn: async (what) => {
            const { url } = await post<{ url: string | null }>(
                platform,
                `/${what}`,
                { teamId },
            );
            if (url) window.location.assign(url);
            else await refresh(queryClient, platform, teamId);
            return Boolean(url);
        },
    });
};

export const useDisconnectChat = (platform: ChatPlatform, teamId: string) => {
    const queryClient = useQueryClient();
    return useMutation<void, Error, "workspace" | "account">({
        mutationFn: async (what) => {
            await axiosAuthorized.deleted(
                pathToApiUrl(`/chat/${platform}/${what}`),
                { params: what === "workspace" ? { teamId } : {} },
            );
        },
        onSettled: () => refresh(queryClient, platform, teamId),
    });
};

/** The platform's page for someone who came from a conversation there. */
export const useChatAccountUrl = (
    platform: ChatPlatform,
    teamId: string,
    workspaceId?: string,
) =>
    useQuery<string, Error>({
        queryKey: ["chat-account-url", platform, teamId, workspaceId],
        enabled: Boolean(teamId),
        queryFn: async () =>
            (
                await post<{ url: string }>(platform, "/account", {
                    teamId,
                    ...(workspaceId ? { workspaceId } : {}),
                })
            ).url,
        ...ONCE,
    });

export const useFinishChat = (
    platform: ChatPlatform,
    state?: string,
    code?: string,
) =>
    useQuery<FinishedConnection, Error>({
        queryKey: ["chat-finish", platform, state],
        enabled: Boolean(state && code),
        queryFn: () =>
            post<FinishedConnection>(platform, "/finish", { state, code }),
        ...ONCE,
    });
