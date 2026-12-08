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

export const codeHostCredentialRejectedEmailMeta = (params: {
    platform: string;
}) => ({
    from: EMAIL_FROM.NOTIFICATIONS,
    subject: `Kody reviews stopped — ${params.platform} rejected the credential`,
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
                    Reconnect
                </Button>
            </Section>
            {prUrl ? (
                <Text style={mutedText}>
                    Pull request that was skipped:{' '}
                    <Link href={prUrl}>{prUrl}</Link>
                </Text>
            ) : null}
            <Text style={mutedText}>
                You will get this email at most once a day while the credential
                is rejected.
            </Text>
        </BrandLayout>
    );
}

CodeHostCredentialRejectedEmail.PreviewProps = {
    title: 'Reviews stopped: Bitbucket rejected the credential',
    body: 'Bitbucket answered HTTP 401 when Kody read a pull request in acme/api. Automatic reviews on this connection are skipped until you reconnect the integration with a valid credential. Bitbucket API tokens expire after at most a year: create a new one and reconnect.',
    settingsUrl: 'https://app.kodus.io/settings/git',
    prUrl: 'https://bitbucket.org/acme/api/pull-requests/1',
} satisfies CodeHostCredentialRejectedEmailProps;

export default CodeHostCredentialRejectedEmail;
