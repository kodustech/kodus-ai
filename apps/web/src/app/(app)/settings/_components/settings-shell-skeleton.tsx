"use client";

import { RouteSkeleton } from "../../_components/route-skeleton";

// Shared settings frame. The skeleton follows the destination route.
export const SettingsShellSkeleton = () => (
    <div className="flex flex-1 flex-col overflow-hidden">
        <RouteSkeleton />
    </div>
);
