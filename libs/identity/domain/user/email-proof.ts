/**
 * How an account proved it owns its address, recorded with `emailVerifiedAt`.
 * Null on accounts verified before this was recorded: what proved them is
 * unknown, so a decision that rests on the proof asks for it again.
 */
export const EMAIL_PROOF = {
    EMAIL: 'email',
    INVITATION: 'invitation',
    OAUTH: 'oauth',
    SSO: 'sso',
} as const;

export type EmailProof = (typeof EMAIL_PROOF)[keyof typeof EMAIL_PROOF];

/**
 * Whether the account's address counts as proven for a decision that rests
 * on it (joining or opening a domain). Where a proof can be mailed, a record
 * that does not say how the address was proven is asked for it again. An SSO
 * sign-in proves the address only where the SSO domain itself was proven:
 * self-hosted SSO domains are taken as declared, so there it proves nothing
 * outside the organization that configured it.
 */
export function hasEmailProof(
    user:
        | {
              emailVerifiedAt?: Date | null;
              emailVerifiedBy?: EmailProof | null;
          }
        | undefined,
    canMailProof: boolean,
    options: { ssoDomainsProven: boolean },
): boolean {
    if (
        user?.emailVerifiedBy === EMAIL_PROOF.SSO &&
        !options.ssoDomainsProven
    ) {
        return false;
    }
    return !!user?.emailVerifiedAt && (!canMailProof || !!user.emailVerifiedBy);
}
