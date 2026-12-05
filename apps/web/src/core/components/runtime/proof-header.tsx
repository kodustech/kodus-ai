"use client";

import type { ReactNode } from "react";
import { usePathname } from "next/navigation";
import { Heading } from "@components/ui/heading";
import { LinkTab, LinkTabs } from "@components/ui/link-tabs";
import { Page } from "@components/ui/page";

/** Title and section tabs shared by Kody Proof screens (Flows and Runs). */
export const ProofHeader = ({ actions }: { actions?: ReactNode }) => {
    const pathname = usePathname();
    const tabs = [
        { href: "/runtime/flows", label: "Flows" },
        { href: "/runtime/runs", label: "Runs" },
    ];
    return (
        <Page.Header>
            <div className="flex flex-col gap-2">
                <Heading variant="h1">Proof</Heading>
                <LinkTabs
                    aria-label="Proof sections"
                    className="-ml-4 shadow-none">
                    {tabs.map((tab) => (
                        <LinkTab
                            key={tab.href}
                            href={tab.href}
                            prefetch
                            active={pathname.startsWith(tab.href)}>
                            {tab.label}
                        </LinkTab>
                    ))}
                </LinkTabs>
            </div>
            {actions && <Page.HeaderActions>{actions}</Page.HeaderActions>}
        </Page.Header>
    );
};
