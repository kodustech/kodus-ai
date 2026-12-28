/**
 * An Azure DevOps organization name as it is written into request URLs and
 * into the scope of a repository's webhook token: one path segment of
 * letters, digits, `-`, `_` and `.`, starting with a letter or digit.
 * Anything else would name a different place once it sits in a URL.
 */
const ORGANIZATION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isAzureOrganizationName(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        ORGANIZATION_NAME.test(value) &&
        !value.includes('..')
    );
}

export function assertAzureOrganizationName(value: unknown): string {
    if (!isAzureOrganizationName(value)) {
        throw new Error('Not an Azure DevOps organization name.');
    }
    return value;
}
