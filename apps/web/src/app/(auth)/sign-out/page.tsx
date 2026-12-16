"use client";

import { Suspense, useEffect } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Heading } from "@components/ui/heading";
import { Page } from "@components/ui/page";
import { Spinner } from "@components/ui/spinner";
import { useReactQueryInvalidateQueries } from "@hooks/use-invalidate-queries";
import { signOut } from "next-auth/react";
import { deleteFiltersInLocalStorage } from "src/app/(app)/issues/_constants";
import { getSetupCookieName } from "src/app/(setup)/setup/_config/setup-progress-cookie";
import { ClientSideCookieHelpers } from "src/core/utils/cookie";

function SignOutContent() {
    const router = useRouter();
    const searchParams = useSearchParams();
    const { removeQueries } = useReactQueryInvalidateQueries();
    const reason = searchParams?.get("reason");
    // Only a path on this site, never another host.
    const returnTo = searchParams?.get("callbackUrl");
    const safeReturnTo =
        returnTo?.startsWith("/") && !returnTo.startsWith("//")
            ? returnTo
            : null;

    useEffect(() => {
        const wipeOwnSetupCookie = async () => {
            try {
                const res = await fetch("/api/auth/session", {
                    cache: "no-store",
                });
                const session = await res.json();
                const userId = session?.user?.userId as string | undefined;
                if (userId) {
                    ClientSideCookieHelpers(
                        getSetupCookieName(userId),
                    ).delete();
                }
            } catch {
                // Session fetch can fail if the auth cookie is already
                // invalid — that's fine, just means we can't target a
                // specific uuid this time. Logout still proceeds.
            }
        };

        const redirectToSignInPage = async () => {
            const params = new URLSearchParams();
            if (reason) params.set("reason", reason);
            if (safeReturnTo) params.set("callbackUrl", safeReturnTo);
            const query = params.toString();
            const callbackUrl = query ? `/sign-in?${query}` : "/sign-in";

            const data = await signOut({
                redirect: false,
                callbackUrl,
            });

            // remove this page from the history, for user to be unable to go back
            router.replace(data.url);
        };

        ClientSideCookieHelpers("global-selected-team-id").delete();
        ClientSideCookieHelpers("started-setup-from-new-setup-page").delete();
        ClientSideCookieHelpers("selectedTeam").delete();
        ClientSideCookieHelpers("cockpit-selected-date-range").delete();
        ClientSideCookieHelpers("cockpit-selected-repository").delete();

        deleteFiltersInLocalStorage();

        removeQueries();

        wipeOwnSetupCookie().finally(redirectToSignInPage);
    }, [reason, safeReturnTo, router, removeQueries]);

    return (
        <Page.Root className="flex h-full w-full flex-row items-center justify-center gap-8">
            <Spinner />
            <Heading variant="h3">Disconnecting...</Heading>
        </Page.Root>
    );
}

export default function App() {
    return (
        <Suspense
            fallback={
                <Page.Root className="flex h-full w-full flex-row items-center justify-center gap-8">
                    <Spinner />
                    <Heading variant="h3">Disconnecting...</Heading>
                </Page.Root>
            }>
            <SignOutContent />
        </Suspense>
    );
}
