"use client";

import { usePathname } from "next/navigation";
import { GoogleTagManager } from "@next/third-parties/google";

// Pages opened from an emailed link carry a one-time token in their URL, and
// that token sets the account's password. Tag Manager reports the full page
// URL, so it is never loaded on them.
const EMAILED_TOKEN_PAGES = [
    "/confirm-email",
    "/invite",
    "/forgot-password/reset",
];

export function loadsTagManager(pathname: string | null): boolean {
    if (!pathname) return false;
    return !EMAILED_TOKEN_PAGES.some(
        (page) => pathname === page || pathname.startsWith(`${page}/`),
    );
}

export function TagManager() {
    const pathname = usePathname();
    if (!loadsTagManager(pathname)) return null;
    return <GoogleTagManager gtmId="GTM-T2TMHK7K" />;
}
