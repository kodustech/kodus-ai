import { Suspense, type PropsWithChildren } from "react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppPageSkeleton } from "@components/system/page-skeletons";
import { getKodyRuntimeAccess } from "src/core/feature-gate/kody-runtime";

import { RuntimeLockedPreview } from "./_components/runtime-locked-preview";

export const metadata: Metadata = {
    title: "Environments",
    openGraph: { title: "Environments" },
};

/**
 * Kody Runtime is a paid alpha. Open (released and licensed): the pages.
 * Released without a license: the locked preview with the plan CTA, like the
 * Cockpit, and no page renders (the API refuses its data to this org).
 * Not released: no route here.
 */
export default async function RuntimeLayout(props: PropsWithChildren) {
    const access = await getKodyRuntimeAccess();
    if (access === "hidden") notFound();
    return (
        <div className="flex flex-1 flex-row overflow-hidden">
            {access === "enabled" ? (
                props.children
            ) : (
                // The license read can be slow (billing cold start): paint
                // the skeleton at once, as the Cockpit does.
                <Suspense fallback={<AppPageSkeleton />}>
                    <RuntimeLockedPreview />
                </Suspense>
            )}
        </div>
    );
}
