import { useMutation, useQuery } from "@tanstack/react-query";
import { axiosAuthorized } from "src/core/utils/axios";
import { pathToApiUrl } from "src/core/utils/helpers";

export interface ChatLinkRequest {
    platform: "discord";
    chatUserName: string;
    workspaceName: string;
    /** Approving also connects the chat workspace to Kodus. */
    connectsWorkspace: boolean;
}

export const useChatLinkRequest = (token: string) =>
    useQuery<ChatLinkRequest, Error>({
        queryKey: ["chat-link", token],
        enabled: Boolean(token),
        queryFn: async () => {
            const { data } = await axiosAuthorized.fetcher<{
                data: ChatLinkRequest;
            }>(pathToApiUrl("/chat/link"), { params: { token } });
            return data;
        },
        retry: false,
        // Read once: approving it makes the request unreadable.
        staleTime: Infinity,
        refetchOnWindowFocus: false,
    });

export const useApproveChatLink = () =>
    useMutation<string, Error, { token: string; teamId: string }>({
        mutationFn: async (body) => {
            const { data } = await axiosAuthorized.post<{
                data: { code: string };
            }>(pathToApiUrl("/chat/link"), body);
            return data.code;
        },
    });
