/**
 * A 404 means the invitation no longer exists: it was accepted already, or
 * the admin removed it. Trying again cannot help then.
 */
export function invitationRefusalMessage(status?: number): string {
    if (status === 404) {
        return "This invitation was already used or is no longer valid. If you accepted it, sign in; otherwise ask your organization administrator for a new invite.";
    }
    return "We couldn't accept this invitation. Please try again or ask your organization administrator for a new invite.";
}
