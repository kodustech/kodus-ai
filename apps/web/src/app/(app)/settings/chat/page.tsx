import type { Metadata } from "next";
import { Page } from "@components/ui/page";

import { DiscordSettings } from "./_components/discord-settings";

export const metadata: Metadata = { title: "Discord" };

export default function ChatSettingsPage() {
    return (
        <Page.Root>
            <Page.Header>
                <Page.TitleContainer>
                    <Page.Title>Discord</Page.Title>
                    <Page.Description>
                        Talk to Kody where your team already talks: ask about
                        pull requests, start reviews and change settings.
                    </Page.Description>
                </Page.TitleContainer>
            </Page.Header>
            <Page.Content>
                <DiscordSettings />
            </Page.Content>
        </Page.Root>
    );
}
