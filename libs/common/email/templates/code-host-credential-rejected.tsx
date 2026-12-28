import * as React from 'react';
import { Button, Heading, Link, Section, Text } from 'react-email';

import { EMAIL_FROM } from '../from';
import {
    BrandLayout,
    baseButton,
    baseHeading,
    baseText,
    mutedText,
} from './_layout';

export type CodeHostCredentialRejectedEmailProps = {
    title: string;
    body: string;
    settingsUrl: string;
    prUrl?: string;
};

/** The subject is the notice's own title, so a 403 does not read as a 401. */
export const codeHostCredentialRejectedEmailMeta = (params: {
    title: string;
}) => ({
    from: EMAIL_FROM.NOTIFICATIONS,
    subject: params.title,
});

function CodeHostCredentialRejectedEmail({
    title,
    body,
    settingsUrl,
    prUrl,
}: CodeHostCredentialRejectedEmailProps) {
    return (
        <BrandLayout preview={title}>
            <Heading style={baseHeading}>{title}</Heading>
            <Text style={baseText}>{body}</Text>
            <Section style={{ margin: '24px 0' }}>
                <Button href={settingsUrl} style={baseButton}>
                    Open Git settings
                </Button>
            </Section>
            {prUrl ? (
                <Text style={mutedText}>
                    Pull request that was skipped:{' '}
                    <Link href={prUrl}>{prUrl}</Link>
                </Text>
            ) : null}
            <Text style={mutedText}>
                While this lasts you get at most one email a day for the
                connection, and one a day for each repository it is refused
                access to.
            </Text>
        </BrandLayout>
    );
}

CodeHostCredentialRejectedEmail.PreviewProps = {
    title: 'Reviews stopped: Bitbucket Cloud rejected the credential',
    body: 'Bitbucket Cloud answered HTTP 401 when Kody read a pull request in acme/api. Automatic reviews on this connection are skipped until its credential is updated in Settings → Git. Bitbucket Cloud API tokens expire after at most a year: create a new one and update the credential with it.',
    settingsUrl: 'https://app.kodus.io/settings/git?updateCredential=conn-1',
    prUrl: 'https://bitbucket.org/acme/api/pull-requests/1',
} satisfies CodeHostCredentialRejectedEmailProps;

export default CodeHostCredentialRejectedEmail;
