import type { Metadata } from "next";
import { Page } from "@components/ui/page";

import { ChatSettings } from "./_components/chat-settings";

export const metadata: Metadata = { title: "Slack & Discord" };

export default function ChatSettingsPage() {
    return (
        <Page.Root>
            <Page.Header>
                <Page.TitleContainer>
                    <Page.Title>Slack &amp; Discord</Page.Title>
                    <Page.Description>
                        Talk to Kody where your team already talks: ask about
                        pull requests, start reviews and change settings.
                    </Page.Description>
                </Page.TitleContainer>
            </Page.Header>
            <Page.Content>
                <ChatSettings platform="slack" />
                <ChatSettings platform="discord" />
            </Page.Content>
        </Page.Root>
    );
}
