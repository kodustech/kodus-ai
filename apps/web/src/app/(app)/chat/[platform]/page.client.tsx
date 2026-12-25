"use client";

import { Button } from "@components/ui/button";
import { Heading } from "@components/ui/heading";
import { Link } from "@components/ui/link";
import { useFinishChat } from "@services/chat-connections/hooks";
import {
    CHAT_PLATFORMS,
    HOW_TO_TALK,
    type ChatPlatform,
} from "@services/chat-connections/platforms";
import { apiErrorMessage } from "src/core/utils/api-error";

import { Problem, Shell, Waiting } from "../_components/shell";

export function FinishClient({
    platform,
    state,
    code,
    cancelled,
}: {
    platform: ChatPlatform;
    state?: string;
    code?: string;
    cancelled: boolean;
}) {
    const { data, error } = useFinishChat(platform, state, code);
    const { name } = CHAT_PLATFORMS[platform];

    if (data) {
        const isWorkspace = data.connected === "workspace";
        return (
            <Shell>
                <div className="flex flex-col gap-2 text-center">
                    <Heading variant="h2" className="text-balance">
                        {isWorkspace
                            ? `Kody is in ${data.workspaceName}`
                            : `Your ${name} is connected`}
                    </Heading>
                    <p className="text-text-secondary text-sm text-pretty">
                        {isWorkspace
                            ? `${HOW_TO_TALK[platform]} Ask a question, start a review or change a setting. `
                            : `Go back to ${name} and ask Kody again. `}
                        It knows you there as{" "}
                        <strong className="text-text-primary">
                            {data.accountName}
                        </strong>{" "}
                        and can do what you can do in Kodus.
                    </p>
                </div>
                <BackToSettings />
            </Shell>
        );
    }

    if (cancelled || error || !state || !code) {
        return (
            <Shell>
                <Problem>
                    {cancelled
                        ? `You cancelled in ${name}. Nothing was connected.`
                        : error
                          ? (apiErrorMessage(error) ??
                            "Something went wrong. Start it again.")
                          : `${name} did not send everything we need. Start it again.`}
                </Problem>
                <BackToSettings />
            </Shell>
        );
    }

    return <Waiting>Connecting {name}…</Waiting>;
}

const BackToSettings = () => (
    <Link href="/settings/plugins?tab=chat" className="self-center">
        <Button decorative variant="helper" size="md">
            Slack & Discord settings
        </Button>
    </Link>
);
