/**
 * What makes one SAML assertion single-use: its ID, and how long that ID has
 * to be remembered (until the last moment the assertion could still be
 * accepted). Read from the assertion node-saml already checked the signature
 * of, never from the unsigned response around it.
 */
export interface SamlAssertionUse {
    assertionId: string;
    keepUntil: Date;
}

/** Kept past the assertion's own end, so a clock a little ahead of the IdP's still finds the ID. */
const MARGIN_MS = 5 * 60 * 1000;
/** For an assertion that names no end, the ID is kept this long. */
const WITHOUT_END_MS = 30 * 24 * 60 * 60 * 1000;

type Attrs = { $?: Record<string, unknown> } | undefined;

const attr = (node: Attrs, name: string): string | undefined => {
    const value = node?.$?.[name];
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
};

/** The assertion's ID and how long to keep it, or null when the assertion carries no ID. */
export function samlAssertionUse(
    profile: { getAssertion?: () => unknown } | null | undefined,
    now: Date = new Date(),
): SamlAssertionUse | null {
    const parsed = profile?.getAssertion?.() as
        | {
              Assertion?: {
                  $?: Record<string, unknown>;
                  Conditions?: Attrs[];
                  Subject?: {
                      SubjectConfirmation?: {
                          SubjectConfirmationData?: Attrs[];
                      }[];
                  }[];
              };
          }
        | undefined;
    const assertion = parsed?.Assertion;
    const assertionId = attr(assertion, 'ID');
    if (!assertionId) return null;

    const ends = [
        attr(assertion?.Conditions?.[0], 'NotOnOrAfter'),
        ...(assertion?.Subject?.[0]?.SubjectConfirmation ?? []).map((c) =>
            attr(c?.SubjectConfirmationData?.[0], 'NotOnOrAfter'),
        ),
    ]
        .map((value) => (value ? Date.parse(value) : NaN))
        .filter((ms) => Number.isFinite(ms));

    const keepUntil = ends.length
        ? new Date(Math.max(...ends, now.getTime()) + MARGIN_MS)
        : new Date(now.getTime() + WITHOUT_END_MS);

    return { assertionId, keepUntil };
}
