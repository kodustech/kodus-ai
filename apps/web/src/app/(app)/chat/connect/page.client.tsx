"use client";

import { useEffect } from "react";
import { useDiscordAccountUrl } from "@services/chat-connections/hooks";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";
import { apiErrorMessage } from "src/core/utils/api-error";

import { Problem, Shell, Waiting } from "../_components/shell";

export function ConnectClient({ serverId }: { serverId?: string }) {
    const { teamId } = useSelectedTeamId();
    const { data: url, error } = useDiscordAccountUrl(teamId, serverId);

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
    return <Waiting>Taking you to Discord…</Waiting>;
}
