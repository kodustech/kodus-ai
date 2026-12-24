"use client";

import { useState } from "react";
import NextLink from "next/link";
import { Button } from "@components/ui/button";
import { Card } from "@components/ui/card";
import { Heading } from "@components/ui/heading";
import { SvgKodus } from "@components/ui/icons/SvgKodus";
import { Page } from "@components/ui/page";
import { Spinner } from "@components/ui/spinner";
import {
    useApproveChatLink,
    useChatLinkRequest,
} from "@services/chat-link/hooks";
import { AlertTriangleIcon, CheckIcon, CopyIcon } from "lucide-react";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";
import { apiErrorMessage } from "src/core/utils/api-error";

const PLATFORM_NAME = { discord: "Discord" } as const;

const TRY_AGAIN = "Something went wrong. Try again in a moment.";

export function ChatLinkClient({ token }: { token: string }) {
    const { teamId } = useSelectedTeamId();
    const request = useChatLinkRequest(token);
    const approve = useApproveChatLink();

    if (!token || request.isError) {
        return (
            <Shell>
                <Problem>
                    {token
                        ? (apiErrorMessage(request.error) ?? TRY_AGAIN)
                        : "This link is not complete. Open it again from the chat."}
                </Problem>
            </Shell>
        );
    }

    if (!request.data) {
        return (
            <Shell>
                <Spinner className="size-7 self-center" />
            </Shell>
        );
    }

    const { chatUserName, workspaceName, connectsWorkspace } = request.data;
    const platform = PLATFORM_NAME[request.data.platform];

    if (approve.data) {
        return (
            <Shell>
                <div className="flex flex-col gap-2 text-center">
                    <Heading variant="h2" className="text-balance">
                        Send this code to Kody
                    </Heading>
                    <p className="text-text-secondary text-sm text-pretty">
                        Paste it in {platform}, in the conversation where Kody
                        sent you the link. It works for a few minutes, and only
                        for {chatUserName}.
                    </p>
                </div>
                <Code value={approve.data} />
                <p className="text-text-tertiary text-center text-xs text-pretty">
                    If someone else sent you the link, don&apos;t give them this
                    code: they would act in Kodus as you.
                </p>
            </Shell>
        );
    }

    return (
        <Shell>
            <div className="flex flex-col gap-2 text-center">
                <Heading variant="h2" className="text-balance">
                    Is this you in {platform}?
                </Heading>
                <p className="text-text-secondary text-sm text-pretty">
                    <strong className="text-text-primary">
                        {chatUserName}
                    </strong>
                    , in{" "}
                    <strong className="text-text-primary">
                        {workspaceName}
                    </strong>
                    , will be able to read and change Kodus as you, by talking
                    to Kody.
                </p>
                {connectsWorkspace && (
                    <p className="text-text-secondary text-sm text-pretty">
                        This also connects {workspaceName} to your Kodus
                        workspace, so your teammates there can link their own
                        accounts.
                    </p>
                )}
            </div>

            {approve.isError && (
                <Problem>{apiErrorMessage(approve.error) ?? TRY_AGAIN}</Problem>
            )}

            <div className="flex flex-col items-stretch gap-2">
                <Button
                    variant="primary"
                    size="md"
                    className="w-full justify-center"
                    loading={approve.isPending}
                    onClick={() => approve.mutate({ token, teamId })}>
                    Yes, that&apos;s me
                </Button>
                <NextLink href="/" className="self-center">
                    <Button variant="cancel" size="sm">
                        No, cancel
                    </Button>
                </NextLink>
            </div>
        </Shell>
    );
}

function Shell({ children }: { children: React.ReactNode }) {
    return (
        <Page.Root className="flex h-full w-full flex-col items-center justify-center overflow-auto">
            <Card
                color="lv1"
                className="flex w-full max-w-md flex-col gap-6 p-8">
                <SvgKodus className="h-7 self-center" />
                {children}
            </Card>
        </Page.Root>
    );
}

function Problem({ children }: { children: React.ReactNode }) {
    return (
        <div
            role="alert"
            className="bg-danger/10 text-danger flex items-start gap-2 rounded-lg p-3 text-sm">
            <AlertTriangleIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
            <span className="text-pretty">{children}</span>
        </div>
    );
}

function Code({ value }: { value: string }) {
    const [copied, setCopied] = useState(false);
    return (
        <div className="bg-card-lv2 flex items-center justify-between gap-3 rounded-lg px-4 py-3">
            <code className="text-text-primary font-mono text-lg tracking-wider">
                {value}
            </code>
            <Button
                variant="helper"
                size="sm"
                leftIcon={copied ? <CheckIcon /> : <CopyIcon />}
                onClick={async () => {
                    await navigator.clipboard.writeText(value);
                    setCopied(true);
                }}>
                {copied ? "Copied" : "Copy"}
            </Button>
        </div>
    );
}
