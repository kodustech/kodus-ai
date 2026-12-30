"use client";

import { useSyncExternalStore, type ReactNode } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@components/ui/tabs";
import { Blocks, Cloud } from "lucide-react";

import { CloudPlugins } from "./cloud-plugins";

function subscribe(callback: () => void) {
    window.addEventListener("hashchange", callback);
    return () => window.removeEventListener("hashchange", callback);
}
export function PluginTabs({ children }: { children: ReactNode }) {
    const tab = useSyncExternalStore(
        subscribe,
        () => (window.location.hash === "#cloud" ? "cloud" : "tools"),
        () => "tools",
    );
    return (
        <Tabs
            value={tab}
            onValueChange={(value) => {
                window.location.hash = value;
            }}>
            <TabsList aria-label="Plugin types" className="text-text-secondary">
                <TabsTrigger value="tools">
                    <span className="flex items-center gap-2">
                        <Blocks size={16} />
                        Tools
                    </span>
                </TabsTrigger>
                <TabsTrigger value="cloud">
                    <span className="flex items-center gap-2">
                        <Cloud size={16} />
                        Cloud providers
                    </span>
                </TabsTrigger>
            </TabsList>
            <TabsContent value="tools" className="gap-5 pt-6">
                {children}
            </TabsContent>
            <TabsContent value="cloud" className="pt-6">
                <CloudPlugins />
            </TabsContent>
        </Tabs>
    );
}
