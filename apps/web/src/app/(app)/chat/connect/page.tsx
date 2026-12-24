import type { Metadata } from "next";

import { ConnectClient } from "./page.client";

export const metadata: Metadata = {
    title: "Connect your Discord account",
};

/** Where Kody sends someone it does not know yet, from a conversation. */
export default async function ConnectDiscordAccountPage({
    searchParams,
}: {
    searchParams: Promise<{ server?: string | string[] }>;
}) {
    const { server } = await searchParams;
    return (
        <ConnectClient
            serverId={typeof server === "string" ? server : undefined}
        />
    );
}
