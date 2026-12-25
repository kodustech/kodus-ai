import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { isChatPlatform } from "@services/chat-connections/platforms";

import { FinishClient } from "./page.client";

export const metadata: Metadata = {
    title: "Connecting your chat",
};

type Param = string | string[] | undefined;
const one = (value: Param) => (typeof value === "string" ? value : undefined);

/** Where Slack or Discord sends people back after they authorize us, or don't. */
export default async function ChatReturnPage({
    params,
    searchParams,
}: {
    params: Promise<{ platform: string }>;
    searchParams: Promise<{ state?: Param; code?: Param; error?: Param }>;
}) {
    const { platform } = await params;
    if (!isChatPlatform(platform)) notFound();
    const { state, code, error } = await searchParams;
    return (
        <FinishClient
            platform={platform}
            state={one(state)}
            code={one(code)}
            cancelled={one(error) === "access_denied"}
        />
    );
}
