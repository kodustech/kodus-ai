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

    // A 403 can be one repository the credential no longer reaches, while the
    // connection's other repositories still review.
    if (status === 403) {
        return {
            title: `Reviews skipped: ${platform} refused access to ${repo ?? 'a repository'}`,
            body: `${answered} Reviews of ${repo ?? 'that repository'} are skipped until the integration can read it again: check the repository access of its token or app, or update its credential in Settings → Git.`,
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
