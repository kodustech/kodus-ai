export type ChatPlatform = "slack" | "discord";

/** The platforms as people call them, with what each calls a workspace. */
export const CHAT_PLATFORMS: Record<
    ChatPlatform,
    { name: string; workspace: string }
> = {
    slack: { name: "Slack", workspace: "workspace" },
    discord: { name: "Discord", workspace: "server" },
};

/** What to do there, once it is connected. */
export const HOW_TO_TALK: Record<ChatPlatform, string> = {
    slack: "Invite Kody to a channel and mention it, or message it directly.",
    discord: "Mention Kody in any channel it can see.",
};

export const isChatPlatform = (value: unknown): value is ChatPlatform =>
    typeof value === "string" && Object.hasOwn(CHAT_PLATFORMS, value);
