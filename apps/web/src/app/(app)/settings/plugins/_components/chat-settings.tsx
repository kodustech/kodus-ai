"use client";

import { useState } from "react";
import { Button } from "@components/ui/button";
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from "@components/ui/card";
import { ConfirmModal } from "@components/ui/confirm-modal";
import { SvgDiscord } from "@components/ui/icons/SvgDiscord";
import { SvgSlack } from "@components/ui/icons/SvgSlack";
import { InlineCode } from "@components/ui/inline-code";
import { Link } from "@components/ui/link";
import { Skeleton } from "@components/ui/skeleton";
import { toast } from "@components/ui/toaster/use-toast";
import {
    useChatConnection,
    useConnectChat,
    useDisconnectChat,
    type ChatConnection,
} from "@services/chat-connections/hooks";
import {
    CHAT_PLATFORMS,
    HOW_TO_TALK,
    type ChatPlatform,
} from "@services/chat-connections/platforms";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";
import { apiErrorMessage } from "src/core/utils/api-error";

import { ChatNotices } from "./chat-notices";

const TRY_AGAIN = "Something went wrong. Try again in a moment.";
const ICONS = { slack: SvgSlack, discord: SvgDiscord };
const CHOOSE: Record<ChatPlatform, string> = {
    slack: "Add Kody to your team's workspace. Slack may ask an admin there to approve it.",
    discord:
        "Choose your team's server in Discord. You need permission to manage it. Your own account is connected along the way.",
};

export function ChatSettings({ platform }: { platform: ChatPlatform }) {
    const { name, workspace: noun } = CHAT_PLATFORMS[platform];
    const { teamId } = useSelectedTeamId();
    const connection = useChatConnection(platform, teamId);
    const connect = useConnectChat(platform, teamId);
    const disconnect = useDisconnectChat(platform, teamId);
    const mayConnect = usePermission(
        Action.Create,
        ResourceType.PluginSettings,
    );
    const mayDisconnect = usePermission(
        Action.Delete,
        ResourceType.PluginSettings,
    );
    const [confirming, setConfirming] = useState<"workspace" | "account">();

    if (connection.isError) {
        return (
            <PlatformCard platform={platform}>
                <p role="alert" className="text-danger text-sm">
                    {apiErrorMessage(connection.error) ?? TRY_AGAIN}
                </p>
            </PlatformCard>
        );
    }
    if (!connection.data) return <Skeleton className="h-52 w-full" />;

    const { available, workspace, account, signIn } = connection.data;
    if (!available) {
        return (
            <PlatformCard
                platform={platform}
                description={
                    mayConnect
                        ? "Not set up on this install. Whoever runs it does this once:"
                        : "Not set up on this install. Ask whoever runs it to do so."
                }>
                {mayConnect && <SetUp {...connection.data} of={platform} />}
            </PlatformCard>
        );
    }

    const showError = (error: Error) =>
        toast({
            variant: "danger",
            title: `Could not change ${name}`,
            description: apiErrorMessage(error) ?? TRY_AGAIN,
        });
    // Until the browser leaves for the platform.
    const leaving = connect.isPending || connect.data === true;
    const connectButton = (what: "workspace" | "account", label: string) => (
        <Button
            size="md"
            variant="primary"
            loading={leaving && connect.variables === what}
            disabled={leaving}
            onClick={() => connect.mutate(what, { onError: showError })}>
            {label}
        </Button>
    );
    const disconnectButton = (what: "workspace" | "account", of: string) => (
        <Button
            size="md"
            variant="cancel"
            aria-label={`Disconnect ${of}`}
            onClick={() => setConfirming(what)}>
            Disconnect
        </Button>
    );

    return (
        <PlatformCard platform={platform}>
            {workspace ? (
                <Row title={workspace.name} detail={HOW_TO_TALK[platform]}>
                    {mayDisconnect &&
                        disconnectButton("workspace", workspace.name)}
                </Row>
            ) : (
                <Row
                    title={`No ${noun} connected`}
                    detail={
                        mayConnect
                            ? CHOOSE[platform]
                            : `An owner of your Kodus organization can connect your team's ${noun}.`
                    }>
                    {mayConnect &&
                        connectButton("workspace", `Connect ${name}`)}
                </Row>
            )}

            {(workspace || account) && (
                <Row
                    title={
                        account
                            ? `You are ${account.name}`
                            : "Kody does not know you there yet"
                    }
                    detail={accountDetail(name, connection.data)}>
                    {account
                        ? !account.matchedByEmail &&
                          disconnectButton("account", `your ${name} account`)
                        : signIn &&
                          connectButton("account", `Connect my ${name}`)}
                </Row>
            )}

            {workspace && <ChatNotices platform={platform} teamId={teamId} />}

            <ConfirmModal
                open={Boolean(confirming)}
                title={
                    confirming === "workspace"
                        ? `Disconnect ${workspace?.name}?`
                        : `Disconnect your ${name}?`
                }
                description={
                    confirming === "workspace"
                        ? `Kody stops answering everyone in that ${noun}. You can connect it again later.`
                        : platform === "slack"
                          ? "Kody then knows you there only if your Slack has the email you use in Kodus."
                          : `Kody stops answering you in ${name} until you connect it again.`
                }
                confirmText="Disconnect"
                loading={disconnect.isPending}
                onCancel={() => setConfirming(undefined)}
                onConfirm={() =>
                    confirming &&
                    disconnect.mutate(confirming, {
                        onError: showError,
                        onSettled: () => setConfirming(undefined),
                    })
                }
            />
        </PlatformCard>
    );
}

function accountDetail(
    name: string,
    { account, signIn }: ChatConnection,
): string {
    if (account) {
        const what = `Kody does in ${name} only what you can do in Kodus.`;
        return account.matchedByEmail
            ? `Recognized by your email. ${what}`
            : what;
    }
    return signIn
        ? `Connect your account so it knows who you are in ${name}.`
        : `Nobody in ${name} has the email you use in Kodus. Use the same one in both.`;
}

function PlatformCard({
    platform,
    description,
    children,
}: {
    platform: ChatPlatform;
    description?: string;
    children?: React.ReactNode;
}) {
    const Icon = ICONS[platform];
    return (
        <Card color="lv1">
            <CardHeader>
                <div className="flex items-center gap-3">
                    <Icon aria-hidden className="size-6 shrink-0" />
                    <CardTitle>{CHAT_PLATFORMS[platform].name}</CardTitle>
                </div>
                {description && (
                    <CardDescription>{description}</CardDescription>
                )}
            </CardHeader>
            {children && (
                <CardContent className="flex flex-col gap-6">
                    {children}
                </CardContent>
            )}
        </Card>
    );
}

function Row({
    title,
    detail,
    children,
}: {
    title: string;
    detail: string;
    children: React.ReactNode;
}) {
    return (
        <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex min-w-0 flex-1 basis-64 flex-col gap-1">
                <span className="text-text-primary truncate text-sm font-semibold">
                    {title}
                </span>
                <span className="text-text-secondary text-sm text-pretty">
                    {detail}
                </span>
            </div>
            {children}
        </div>
    );
}

/** The install has no application of the platform yet. */
function SetUp({
    of,
    setUpUrl,
    redirectUri,
}: ChatConnection & { of: ChatPlatform }) {
    return (
        <ol className="text-text-secondary flex list-decimal flex-col gap-2 pl-5 text-sm">
            {of === "slack" ? (
                <>
                    <li>
                        <Link href={setUpUrl} target="_blank">
                            Create the Slack app
                        </Link>
                        . The page opens filled in: choose your workspace and
                        confirm.
                    </li>
                    <li>
                        On its Install App page, install it and copy the bot
                        token to <InlineCode>SLACK_BOT_TOKEN</InlineCode>.
                    </li>
                    <li>
                        On its Basic Information page, generate an app-level
                        token with the scope{" "}
                        <InlineCode>connections:write</InlineCode> and copy it
                        to <InlineCode>SLACK_APP_TOKEN</InlineCode>.
                    </li>
                </>
            ) : (
                <>
                    <li>
                        Create an application in{" "}
                        <Link href={setUpUrl} target="_blank">
                            Discord&apos;s developer portal
                        </Link>
                        .
                    </li>
                    <li>
                        On its Bot page, turn on Message Content Intent and copy
                        the token to <InlineCode>DISCORD_BOT_TOKEN</InlineCode>.
                    </li>
                    <li>
                        On its OAuth2 page, copy the client secret to{" "}
                        <InlineCode>DISCORD_CLIENT_SECRET</InlineCode> and add
                        this redirect: <InlineCode>{redirectUri}</InlineCode>
                    </li>
                </>
            )}
            <li>Restart Kodus.</li>
        </ol>
    );
}
