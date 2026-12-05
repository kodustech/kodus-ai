import * as React from 'react';
import { Heading, Text } from 'react-email';

import { EMAIL_FROM } from '../from';
import { BrandLayout, baseHeading, baseText, mutedText } from './_layout';

export type OrganizationDeletedEmailProps = {
    organizationName: string;
};

export const organizationDeletedEmailMeta = (params: {
    organizationName: string;
}) => ({
    from: EMAIL_FROM.NOTIFICATIONS,
    subject: `${params.organizationName} was deleted`,
});

function OrganizationDeletedEmail({
    organizationName,
}: OrganizationDeletedEmailProps) {
    return (
        <BrandLayout preview={`${organizationName} was deleted on Kodus`}>
            <Heading style={baseHeading}>
                A workspace you belong to was deleted
            </Heading>
            <Text style={baseText}>
                An owner of <strong>{organizationName}</strong> deleted the
                workspace on Kodus. You no longer have access to it, and its
                data is being removed.
            </Text>
            <Text style={mutedText}>
                If you think this was a mistake, contact the workspace owner.
            </Text>
        </BrandLayout>
    );
}

OrganizationDeletedEmail.PreviewProps = {
    organizationName: 'Example Workspace',
} satisfies OrganizationDeletedEmailProps;

export default OrganizationDeletedEmail;
