"use client";

import { useEffect } from "react";
import { useChatAccountUrl } from "@services/chat-connections/hooks";
import {
    CHAT_PLATFORMS,
    type ChatPlatform,
} from "@services/chat-connections/platforms";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";
import { apiErrorMessage } from "src/core/utils/api-error";

import { Problem, Shell, Waiting } from "../_components/shell";

export function ConnectClient({
    platform,
    workspaceId,
}: {
    platform: ChatPlatform;
    workspaceId?: string;
}) {
    const { teamId } = useSelectedTeamId();
    const { data: url, error } = useChatAccountUrl(
        platform,
        teamId,
        workspaceId,
    );

    useEffect(() => {
        // Out of the history: going back returns to the conversation.
        if (url) window.location.replace(url);
    }, [url]);

    if (error) {
        return (
            <Shell>
                <Problem>
                    {apiErrorMessage(error) ??
                        "Something went wrong. Try again in a moment."}
                </Problem>
            </Shell>
        );
    }
    return <Waiting>Taking you to {CHAT_PLATFORMS[platform].name}…</Waiting>;
}
