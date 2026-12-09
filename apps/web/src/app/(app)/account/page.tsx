import { Page } from "@components/ui/page";
import { auth } from "src/core/config/auth";
import { DeleteAccountSection } from "src/features/data-deletion/delete-account-section";

/** The signed-in user's own account. Open to every role. */
export default async function AccountPage() {
    const session = await auth();
    const email = session?.user.email ?? "";

    return (
        <Page.Root>
            <Page.Header>
                <Page.TitleContainer>
                    <Page.Title>Account</Page.Title>
                    <Page.Description>{email}</Page.Description>
                </Page.TitleContainer>
            </Page.Header>
            <Page.Content className="flex max-w-3xl flex-col gap-10">
                <DeleteAccountSection email={email} />
            </Page.Content>
        </Page.Root>
    );
}
