"use client";

import type { ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@components/ui/tabs";
import { Blocks, MessageSquare } from "lucide-react";

import { ChatSettings } from "./chat-settings";
import { People } from "./people";

export function PluginTabs({ children }: { children: ReactNode }) {
    const tab = useSearchParams().get("tab") === "chat" ? "chat" : "tools";
    return (
        <Tabs
            value={tab}
            // In the address, and without asking the server for the page again.
            onValueChange={(value) =>
                window.history.pushState(null, "", `?tab=${value}`)
            }>
            <TabsList aria-label="Plugin types" className="text-text-secondary">
                <TabsTrigger value="tools">
                    <span className="flex items-center gap-2">
                        <Blocks size={16} />
                        Tools
                    </span>
                </TabsTrigger>
                <TabsTrigger value="chat">
                    <span className="flex items-center gap-2">
                        <MessageSquare size={16} />
                        Slack &amp; Discord
                    </span>
                </TabsTrigger>
            </TabsList>
            <TabsContent value="tools" className="gap-5 pt-6">
                {children}
            </TabsContent>
            <TabsContent value="chat" className="gap-5 pt-6">
                <p className="text-text-secondary text-sm text-pretty">
                    Talk to Kody where your team already talks: ask about pull
                    requests, start reviews and change settings.
                </p>
                <ChatSettings platform="slack" />
                <ChatSettings platform="discord" />
                <People />
            </TabsContent>
        </Tabs>
    );
}
