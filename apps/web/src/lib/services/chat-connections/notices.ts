import {
    useMutation,
    useQuery,
    useQueryClient,
    type QueryClient,
} from "@tanstack/react-query";
import { axiosAuthorized } from "src/core/utils/axios";
import { pathToApiUrl } from "src/core/utils/helpers";

import type { ChatPlatform } from "./platforms";

export interface ChatPlace {
    id: string;
    name: string;
}

export interface ChatNoticeEvent {
    event: string;
    label: string;
    category: string;
    to: "channel" | "direct" | "off";
    /** Only when it goes to another channel than the others. */
    channel?: ChatPlace;
}

export interface ChatNoticeSettings {
    /** Null: nobody chose one, so nothing is sent. */
    channel: ChatPlace | null;
    events: ChatNoticeEvent[];
}

const url = (platform: ChatPlatform, path = "") =>
    pathToApiUrl(`/notifications/chat/${platform}${path}`);

const key = (platform: ChatPlatform, teamId: string) => [
    "chat-notices",
    platform,
    teamId,
];

export const useChatNotices = (
    platform: ChatPlatform,
    teamId: string,
    enabled: boolean,
) =>
    useQuery<ChatNoticeSettings, Error>({
        queryKey: key(platform, teamId),
        enabled: enabled && Boolean(teamId),
        queryFn: async () => {
            const { data } = await axiosAuthorized.fetcher<{
                data: ChatNoticeSettings;
            }>(url(platform), { params: { teamId } });
            return data;
        },
    });

/** Asked of the platform: someone may have just invited Kody to one. */
export const useChatPlaces = (
    platform: ChatPlatform,
    teamId: string,
    enabled: boolean,
) =>
    useQuery<ChatPlace[], Error>({
        queryKey: [...key(platform, teamId), "channels"],
        enabled: enabled && Boolean(teamId),
        refetchOnWindowFocus: "always",
        queryFn: async () => {
            const { data } = await axiosAuthorized.fetcher<{
                data: ChatPlace[];
            }>(url(platform, "/channels"), { params: { teamId } });
            return data;
        },
    });

const refresh = (
    queryClient: QueryClient,
    platform: ChatPlatform,
    teamId: string,
) =>
    queryClient.invalidateQueries({
        queryKey: key(platform, teamId),
        exact: true,
    });

/** Null: none, and nothing is sent. */
export const useSetNoticeChannel = (platform: ChatPlatform, teamId: string) => {
    const queryClient = useQueryClient();
    return useMutation<void, Error, string | null>({
        mutationFn: async (channel) => {
            if (channel) {
                await axiosAuthorized.put(url(platform, "/channel"), {
                    teamId,
                    channel,
                });
            } else {
                await axiosAuthorized.deleted(url(platform, "/channel"), {
                    params: { teamId },
                });
            }
        },
        onSettled: () => refresh(queryClient, platform, teamId),
    });
};

export interface NoticeEventsChange {
    platform: ChatPlatform;
    events: string[];
    to: ChatNoticeEvent["to"];
    channel?: string;
}

export const useSetNoticeEvents = (teamId: string) => {
    const queryClient = useQueryClient();
    return useMutation<void, Error, NoticeEventsChange[]>({
        mutationFn: async (changes) => {
            // One at a time: each rewrites the choices of its platform.
            for (const { platform, ...change } of changes) {
                await axiosAuthorized.put(url(platform, "/destinations"), {
                    teamId,
                    ...change,
                });
            }
        },
        onSettled: (_data, _error, changes) =>
            Promise.all(
                [...new Set(changes.map(({ platform }) => platform))].map(
                    (platform) => refresh(queryClient, platform, teamId),
                ),
            ),
    });
};
