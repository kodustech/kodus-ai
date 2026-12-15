import { Metadata } from "next";
import { redirect } from "next/navigation";
import { auth } from "src/core/config/auth";
import { AuthProvider } from "src/core/providers/auth.provider";

import { ConfirmEmailAuthenticatedView } from "./_components/confirm-email-authenticated.client";
import { ConfirmEmailGuestView } from "./_components/confirm-email-guest.client";

export const metadata: Metadata = {
    title: "Confirm email",
};

export default async function ConfirmEmailPage({
    searchParams,
}: {
    searchParams: Promise<{ token?: string | string[] }>;
}) {
    const session = await auth();
    const { token } = await searchParams;

    const normalizedStatus = session?.user?.status
        ? String(session.user.status).toLowerCase()
        : undefined;

    const requiresEmailConfirmation = normalizedStatus
        ? ["pending", "pending_email"].includes(normalizedStatus)
        : false;

    // A signed-in ACTIVE account may still hold an unproven email (a
    // self-hosted password sign-up): a link it opens is submitted here.
    if (session && !requiresEmailConfirmation && !token) {
        redirect("/settings");
    }

    if (!session || !requiresEmailConfirmation) {
        return <ConfirmEmailGuestView />;
    }

    return (
        <AuthProvider session={session}>
            <ConfirmEmailAuthenticatedView />
        </AuthProvider>
    );
}
