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
import { InlineCode } from "@components/ui/inline-code";
import { Link } from "@components/ui/link";
import { Skeleton } from "@components/ui/skeleton";
import { toast } from "@components/ui/toaster/use-toast";
import {
    useConnectDiscord,
    useDisconnectDiscord,
    useDiscordConnection,
} from "@services/chat-connections/hooks";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";
import { apiErrorMessage } from "src/core/utils/api-error";

const TRY_AGAIN = "Something went wrong. Try again in a moment.";

const showError = (error: Error) =>
    toast({
        variant: "danger",
        title: "Could not change Discord",
        description: apiErrorMessage(error) ?? TRY_AGAIN,
    });

export function DiscordSettings() {
    const { teamId } = useSelectedTeamId();
    const connection = useDiscordConnection(teamId);
    const connect = useConnectDiscord(teamId);
    const disconnect = useDisconnectDiscord(teamId);
    const mayConnect = usePermission(
        Action.Create,
        ResourceType.PluginSettings,
    );
    const mayDisconnect = usePermission(
        Action.Delete,
        ResourceType.PluginSettings,
    );
    const [confirming, setConfirming] = useState<"server" | "account">();

    if (connection.isError) {
        return (
            <p role="alert" className="text-danger text-sm">
                {apiErrorMessage(connection.error) ?? TRY_AGAIN}
            </p>
        );
    }
    if (!connection.data) return <Skeleton className="h-52 w-full" />;

    const { available, redirectUri, server, account } = connection.data;
    // Until the browser leaves for Discord.
    const leaving = connect.isPending || connect.isSuccess;
    const start = (what: "server" | "account") =>
        connect.mutate(what, { onError: showError });

    if (!available) {
        return <SetUp redirectUri={redirectUri} shown={mayConnect} />;
    }

    return (
        <>
            <Card color="lv1">
                <CardHeader>
                    <div className="flex items-center gap-3">
                        <SvgDiscord aria-hidden className="size-6 shrink-0" />
                        <CardTitle>Server</CardTitle>
                    </div>
                </CardHeader>
                <CardContent>
                    {server ? (
                        <Row
                            title={server.name}
                            detail="Mention Kody in any channel it can see.">
                            {mayDisconnect && (
                                <Button
                                    size="md"
                                    variant="cancel"
                                    onClick={() => setConfirming("server")}>
                                    Disconnect
                                </Button>
                            )}
                        </Row>
                    ) : (
                        <Row
                            title="No server connected"
                            detail={
                                mayConnect
                                    ? "Choose your team's server in Discord. You need permission to manage it. Your own account is connected along the way."
                                    : "An owner of your Kodus organization can connect your team's server."
                            }>
                            {mayConnect && (
                                <Button
                                    size="md"
                                    variant="primary"
                                    loading={
                                        leaving &&
                                        connect.variables === "server"
                                    }
                                    disabled={leaving}
                                    onClick={() => start("server")}>
                                    Connect Discord
                                </Button>
                            )}
                        </Row>
                    )}
                </CardContent>
            </Card>

            {(server || account) && (
                <Card color="lv1">
                    <CardHeader>
                        <CardTitle>Your account</CardTitle>
                        <CardDescription>
                            Kody does in Discord only what you can do in Kodus.
                        </CardDescription>
                    </CardHeader>
                    <CardContent>
                        {account ? (
                            <Row
                                title={account.name}
                                detail="Kody knows you by this account.">
                                <Button
                                    size="md"
                                    variant="cancel"
                                    onClick={() => setConfirming("account")}>
                                    Disconnect
                                </Button>
                            </Row>
                        ) : (
                            <Row
                                title="Not connected"
                                detail="Connect it so Kody knows who you are there.">
                                <Button
                                    size="md"
                                    variant="primary"
                                    loading={
                                        leaving &&
                                        connect.variables === "account"
                                    }
                                    disabled={leaving}
                                    onClick={() => start("account")}>
                                    Connect my Discord
                                </Button>
                            </Row>
                        )}
                    </CardContent>
                </Card>
            )}

            <ConfirmModal
                open={Boolean(confirming)}
                title={
                    confirming === "server"
                        ? `Disconnect ${server?.name}?`
                        : "Disconnect your Discord?"
                }
                description={
                    confirming === "server"
                        ? "Kody stops answering everyone in that server. You can connect it again later."
                        : "Kody stops answering you in Discord until you connect it again."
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
        </>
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

/** The install has no Discord application yet. */
function SetUp({
    redirectUri,
    shown,
}: {
    redirectUri: string;
    shown: boolean;
}) {
    return (
        <Card color="lv1">
            <CardHeader>
                <CardTitle>Discord is not set up on this install</CardTitle>
                <CardDescription>
                    {shown
                        ? "Whoever runs this Kodus install does this once:"
                        : "Ask whoever runs this Kodus install to set it up."}
                </CardDescription>
            </CardHeader>
            {shown && (
                <CardContent>
                    <ol className="text-text-secondary flex list-decimal flex-col gap-2 pl-5 text-sm">
                        <li>
                            Create an application in{" "}
                            <Link
                                href="https://discord.com/developers/applications"
                                target="_blank">
                                Discord&apos;s developer portal
                            </Link>
                            .
                        </li>
                        <li>
                            On its Bot page, turn on Message Content Intent and
                            copy the token to{" "}
                            <InlineCode>DISCORD_BOT_TOKEN</InlineCode>.
                        </li>
                        <li>
                            On its OAuth2 page, copy the client secret to{" "}
                            <InlineCode>DISCORD_CLIENT_SECRET</InlineCode> and
                            add this redirect:{" "}
                            <InlineCode>{redirectUri}</InlineCode>
                        </li>
                        <li>Restart the Kodus API.</li>
                    </ol>
                </CardContent>
            )}
        </Card>
    );
}
