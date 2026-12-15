import * as React from 'react';
import { Heading, Text } from 'react-email';

import { EMAIL_FROM } from '../from';
import { BrandLayout, baseHeading, baseText, mutedText } from './_layout';

export type OrganizationDeletionStartedEmailProps = {
    organizationName: string;
};

export const organizationDeletionStartedEmailMeta = (params: {
    organizationName: string;
}) => ({
    from: EMAIL_FROM.NOTIFICATIONS,
    subject: `We're deleting ${params.organizationName}`,
});

function OrganizationDeletionStartedEmail({
    organizationName,
}: OrganizationDeletionStartedEmailProps) {
    return (
        <BrandLayout preview={`${organizationName} is being deleted`}>
            <Heading style={baseHeading}>
                Your workspace is being deleted
            </Heading>
            <Text style={baseText}>
                You asked us to delete <strong>{organizationName}</strong> on
                Kodus. Every member has been signed out, reviews have stopped,
                and its integrations are switched off.
            </Text>
            <Text style={baseText}>
                We are now removing its data. When everything is gone, we will
                email you a confirmation listing anything you need to remove by
                hand on your Git provider and the data we keep, with how long.
            </Text>
            <Text style={mutedText}>
                This cannot be undone. If you did not ask for this, reply to
                this email right away.
            </Text>
        </BrandLayout>
    );
}

OrganizationDeletionStartedEmail.PreviewProps = {
    organizationName: 'Example Workspace',
} satisfies OrganizationDeletionStartedEmailProps;

export default OrganizationDeletionStartedEmail;
