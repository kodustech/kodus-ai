"use client";

import { Button } from "@components/ui/button";
import { Heading } from "@components/ui/heading";
import { Link } from "@components/ui/link";
import { useFinishDiscord } from "@services/chat-connections/hooks";
import { apiErrorMessage } from "src/core/utils/api-error";

import { Problem, Shell, Waiting } from "../_components/shell";

export function FinishClient({
    state,
    code,
    cancelled,
}: {
    state?: string;
    code?: string;
    cancelled: boolean;
}) {
    const { data, error } = useFinishDiscord(state, code);

    if (data) {
        const isServer = data.connected === "workspace";
        return (
            <Shell>
                <div className="flex flex-col gap-2 text-center">
                    <Heading variant="h2" className="text-balance">
                        {isServer
                            ? `Kody is in ${data.serverName}`
                            : "Your Discord is connected"}
                    </Heading>
                    <p className="text-text-secondary text-sm text-pretty">
                        {isServer
                            ? "Mention Kody in any channel it can see to ask a question, start a review or change a setting. "
                            : "Go back to Discord and ask Kody again. "}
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
                        ? "You cancelled in Discord. Nothing was connected."
                        : error
                          ? (apiErrorMessage(error) ??
                            "Something went wrong. Start it again.")
                          : "Discord did not send everything we need. Start it again."}
                </Problem>
                <BackToSettings />
            </Shell>
        );
    }

    return <Waiting>Connecting Discord…</Waiting>;
}

const BackToSettings = () => (
    <Link href="/settings/chat" className="self-center">
        <Button decorative variant="helper" size="md">
            Discord settings
        </Button>
    </Link>
);
