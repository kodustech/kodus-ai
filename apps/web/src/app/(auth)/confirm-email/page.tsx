import { Metadata } from "next";
import { redirect } from "next/navigation";
import { auth } from "src/core/config/auth";
import { AuthProvider } from "src/core/providers/auth.provider";

import { ConfirmEmailAuthenticatedView } from "./_components/confirm-email-authenticated.client";
import { ConfirmEmailGuestView } from "./_components/confirm-email-guest.client";

export const metadata: Metadata = {
    title: "Confirm email",
};

export default async function ConfirmEmailPage(props: {
    searchParams: Promise<{ token?: string }>;
}) {
    const [session, searchParams] = await Promise.all([
        auth(),
        props.searchParams,
    ]);

    const normalizedStatus = session?.user?.status
        ? String(session.user.status).toLowerCase()
        : undefined;

    const requiresEmailConfirmation = normalizedStatus
        ? ["pending", "pending_email"].includes(normalizedStatus)
        : false;

    // An active account opens a confirmation link to verify its address
    // before joining an organization by email domain: confirm, then go back
    // to choosing the organization.
    if (session && !requiresEmailConfirmation && searchParams?.token) {
        return (
            <ConfirmEmailGuestView
                successPath="/setup/choose-workspace"
                backHref="/setup/choose-workspace"
                backLabel="Back to choosing an organization"
            />
        );
    }

    if (session && !requiresEmailConfirmation) {
        redirect("/settings");
    }

    if (!session) {
        return <ConfirmEmailGuestView />;
    }

    return (
        <AuthProvider session={session}>
            <ConfirmEmailAuthenticatedView />
        </AuthProvider>
    );
}
