import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { isChatPlatform } from "@services/chat-connections/platforms";

import { ConnectClient } from "./page.client";

export const metadata: Metadata = {
    title: "Connect your account",
};

type Param = string | string[] | undefined;

/** Where Kody sends someone it does not know yet, from a conversation. */
export default async function ConnectChatAccountPage({
    searchParams,
}: {
    searchParams: Promise<{ platform?: Param; workspace?: Param }>;
}) {
    const { platform, workspace } = await searchParams;
    if (!isChatPlatform(platform)) notFound();
    return (
        <ConnectClient
            platform={platform}
            workspaceId={typeof workspace === "string" ? workspace : undefined}
        />
    );
}
