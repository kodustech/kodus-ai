import { unstable_rethrow as rethrowNextControlFlow } from "next/navigation";
import { Heading } from "@components/ui/heading";
import { Page } from "@components/ui/page";
import { getOrganizationName } from "@services/organizations/fetch";

// Only the owner sets up a workspace. A member who arrives before that is
// done waits here instead of seeing setup screens the API would refuse.
export default async function WaitingForOwner() {
    // The name is only a nicety: without it the page still says what to do.
    // A sign-in redirect from the fetch still has to go through.
    const organizationName = await getOrganizationName().catch(
        (error: unknown) => {
            rethrowNextControlFlow(error);
            return null;
        },
    );

    return (
        <Page.Root className="mx-auto flex min-h-full w-full max-w-xl flex-col items-center justify-center gap-4 p-6 text-center">
            <Heading variant="h2">Your workspace is almost ready</Heading>
            <p className="text-text-secondary text-sm">
                The owner of{" "}
                {organizationName ? (
                    <strong>{organizationName}</strong>
                ) : (
                    "your organization"
                )}{" "}
                still needs to finish setting up Kodus. Once that is done,
                reload this page to start using it.
            </p>
        </Page.Root>
    );
}
