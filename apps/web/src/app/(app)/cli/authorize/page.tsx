import type { Metadata } from "next";

import { CliAuthorizeClient } from "./_components/page.client";

export const metadata: Metadata = {
    title: "Authorize CLI",
};

export default async function CliAuthorizePage({
    searchParams,
}: {
    searchParams: Promise<{ state?: string }>;
}) {
    // A device code is never read from the URL: the person types the one
    // their terminal shows (see CliAuthorizeClient).
    const { state } = await searchParams;
    return <CliAuthorizeClient state={state} />;
}
