import { gitCredentialLink } from './app-links';

/**
 * Wording shared by the in-app and email copies of
 * `integration.code_host_credential_rejected`.
 */
export function describeCodeHostRefusal(m: Record<string, unknown>): {
    title: string;
    body: string;
} {
    const platform = (m.platform as string) || 'The Git provider';
    const status =
        m.httpStatus === 401 || m.httpStatus === 403 ? m.httpStatus : undefined;
    const repo =
        typeof m.repoName === 'string' && m.repoName ? m.repoName : undefined;
    const where = repo ? `a pull request in ${repo}` : 'a pull request';
    const answered = status
        ? `${platform} answered HTTP ${status} when Kody read ${where}.`
        : `${platform} refused the credential when Kody read ${where}.`;

    // A GitHub App installation or an OAuth grant has no credential of the
    // customer's to update: the integration is reconnected instead.
    const viaApp = m.credentialKind === 'app';

    // A 403 can be one repository the credential no longer reaches, while the
    // connection's other repositories still review.
    if (status === 403) {
        const remedy = viaApp
            ? 'check the repository access of its app installation or of the account it was connected with, or reconnect the integration in Settings → Git.'
            : 'check the repository access of its token or app, or update its credential in Settings → Git.';
        return {
            title: `Reviews skipped: ${platform} refused access to ${repo ?? 'a repository'}`,
            body: `${answered} Reviews of ${repo ?? 'that repository'} are skipped until the integration can read it again: ${remedy}`,
        };
    }

    if (viaApp) {
        return {
            title: `Reviews stopped: ${platform} rejected the credential`,
            body: `${answered} Automatic reviews on this connection are skipped until the integration is reconnected in Settings → Git.`,
        };
    }

    // Atlassian API tokens expire after at most a year; a Data Center
    // server's tokens are its own, and an unknown product gets no advice.
    const bitbucketHint =
        platform === 'Bitbucket Cloud'
            ? ' Bitbucket Cloud API tokens expire after at most a year: create a new one and update the credential with it.'
            : '';

    return {
        title: `Reviews stopped: ${platform} rejected the credential`,
        body: `${answered} Automatic reviews on this connection are skipped until its credential is updated in Settings → Git.${bitbucketHint}`,
    };
}

/**
 * Where the notice sends its reader: the credential update of the connection,
 * or the Git settings when the connection is an app or OAuth one.
 */
export const codeHostRefusalLink = (m: Record<string, unknown>): string =>
    gitCredentialLink(m.credentialKind === 'app' ? undefined : m.integrationId);
