/**
 * The rule for renaming an organization, shared by the API and the General
 * settings screen. It keeps the setup screen's limits (required, at most 100
 * characters) and adds that the name, once trimmed, has a letter: digits are
 * allowed ("R10"), a name of digits alone ("123456") is not.
 *
 * The setup flow keeps its own, looser check; this rule is only for renames.
 *
 * The web build copies this file alone (docker/Dockerfile.web): it imports
 * nothing.
 */
export const ORGANIZATION_NAME_MAX_LENGTH = 100;

const HAS_LETTER = /\p{L}/u;

export type OrganizationNameProblem = 'required' | 'too_long' | 'no_letter';

export const ORGANIZATION_NAME_MESSAGES: Record<
    OrganizationNameProblem,
    string
> = {
    required: 'The organization name is required.',
    too_long: `The organization name must have at most ${ORGANIZATION_NAME_MAX_LENGTH} characters.`,
    no_letter: 'The organization name must contain at least one letter.',
};

export function normalizeOrganizationName(value: string): string {
    return value.trim();
}

/** The first problem with a name, or null when it can be saved. */
export function organizationNameProblem(
    value: unknown,
): OrganizationNameProblem | null {
    if (typeof value !== 'string') return 'required';
    const name = normalizeOrganizationName(value);
    if (!name) return 'required';
    if (name.length > ORGANIZATION_NAME_MAX_LENGTH) return 'too_long';
    if (!HAS_LETTER.test(name)) return 'no_letter';
    return null;
}
