import type { Metadata } from "next";
import { PageBoundary } from "src/core/components/page-boundary";

import { SettingsShellSkeleton } from "./_components/settings-shell-skeleton";

export const metadata: Metadata = {
    title: "Code Review Settings",
    openGraph: { title: "Code Review Settings" },
};

// Keep the shared frame independent of the Code Review configuration.
// Next preserves this layout when switching between settings pages.
export default function Layout({ children }: React.PropsWithChildren) {
    return (
        <div className="flex flex-1 flex-col overflow-hidden">
            <PageBoundary
                loading={<SettingsShellSkeleton />}
                errorVariant="card"
                errorMessage="Failed to load settings. Please try again.">
                {children}
            </PageBoundary>
        </div>
    );
}
