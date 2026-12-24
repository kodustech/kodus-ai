import type { Metadata } from "next";

import { ChatLinkClient } from "./_components/page.client";

export const metadata: Metadata = {
    title: "Link your chat account",
};

export default async function ChatLinkPage({
    searchParams,
}: {
    searchParams: Promise<{ token?: string }>;
}) {
    const { token } = await searchParams;
    return <ChatLinkClient token={typeof token === "string" ? token : ""} />;
}
