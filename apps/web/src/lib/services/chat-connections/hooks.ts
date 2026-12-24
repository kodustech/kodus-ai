import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { axiosAuthorized } from "src/core/utils/axios";
import { pathToApiUrl } from "src/core/utils/helpers";

export interface DiscordConnection {
    /** Whether this install has a Discord application set up. */
    available: boolean;
    /** The address to register in Discord when setting one up. */
    redirectUri: string;
    server: { id: string; name: string } | null;
    account: { name: string } | null;
}

export interface FinishedConnection {
    connected: "workspace" | "account";
    accountName: string;
    serverName?: string;
}

const DISCORD = "/chat/discord";
const key = (teamId?: string) => ["discord-connection", teamId];

// Each of these works once: read again, it would fail.
const ONCE = {
    retry: false,
    retryOnMount: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
} as const;

const post = async <T>(path: string, body: object) => {
    const { data } = await axiosAuthorized.post<{ data: T }>(
        pathToApiUrl(`${DISCORD}${path}`),
        body,
    );
    return data;
};

export const useDiscordConnection = (teamId: string) =>
    useQuery<DiscordConnection, Error>({
        queryKey: key(teamId),
        enabled: Boolean(teamId),
        queryFn: async () => {
            const { data } = await axiosAuthorized.fetcher<{
                data: DiscordConnection;
            }>(pathToApiUrl(DISCORD), { params: { teamId } });
            return data;
        },
    });

/** Starts connecting and leaves for Discord. */
export const useConnectDiscord = (teamId: string) =>
    useMutation<void, Error, "server" | "account">({
        mutationFn: async (what) => {
            const { url } = await post<{ url: string }>(`/${what}`, { teamId });
            window.location.assign(url);
        },
    });

export const useDisconnectDiscord = (teamId: string) => {
    const queryClient = useQueryClient();
    return useMutation<void, Error, "server" | "account">({
        mutationFn: async (what) => {
            await axiosAuthorized.deleted(pathToApiUrl(`${DISCORD}/${what}`), {
                params: what === "server" ? { teamId } : {},
            });
        },
        onSettled: () =>
            queryClient.invalidateQueries({ queryKey: key(teamId) }),
    });
};

/** The page of Discord for someone who came from a conversation there. */
export const useDiscordAccountUrl = (teamId: string, serverId?: string) =>
    useQuery<string, Error>({
        queryKey: ["discord-account-url", teamId, serverId],
        enabled: Boolean(teamId),
        queryFn: async () =>
            (
                await post<{ url: string }>("/account", {
                    teamId,
                    ...(serverId ? { serverId } : {}),
                })
            ).url,
        ...ONCE,
    });

export const useFinishDiscord = (state?: string, code?: string) =>
    useQuery<FinishedConnection, Error>({
        queryKey: ["discord-finish", state],
        enabled: Boolean(state && code),
        queryFn: () => post<FinishedConnection>("/finish", { state, code }),
        ...ONCE,
    });
