/**
 * Wording shared by the in-app and email copies of
 * `integration.code_host_credential_rejected`.
 */
export function describeCodeHostRefusal(m: Record<string, unknown>): {
    title: string;
    body: string;
} {
    const platform = (m.platform as string) || 'The Git provider';
    const status = m.httpStatus === 403 ? 403 : 401;
    const where = m.repoName
        ? `a pull request in ${m.repoName as string}`
        : 'a pull request';

    const title =
        status === 403
            ? `Reviews stopped: ${platform} refused access to Kodus`
            : `Reviews stopped: ${platform} rejected the credential`;

    const fix =
        status === 403
            ? 'reconnect the integration with a credential that can read the repository'
            : 'reconnect the integration with a valid credential';

    // Atlassian API tokens expire after at most a year.
    const bitbucketHint = /bitbucket/i.test(platform)
        ? ' Bitbucket API tokens expire after at most a year: create a new one and reconnect.'
        : '';

    return {
        title,
        body: `${platform} answered HTTP ${status} when Kody read ${where}. Automatic reviews on this connection are skipped until you ${fix}.${bitbucketHint}`,
    };
}
