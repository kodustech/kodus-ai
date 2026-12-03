import * as React from 'react';
import { Heading, Section, Text } from 'react-email';

import { EMAIL_FROM } from '../from';
import { BrandLayout, baseHeading, baseText, mutedText } from './_layout';

export type OrganizationDeletionCompletedEmailProps = {
    organizationName: string;
    /** Git provider resources we could not remove, for the customer to remove. */
    manualCleanup: Array<{ provider: string; target: string }>;
    /** What is kept, and for how long. */
    retained: Array<{ what: string; window: string }>;
};

export const organizationDeletionCompletedEmailMeta = (params: {
    organizationName: string;
}) => ({
    from: EMAIL_FROM.NOTIFICATIONS,
    subject: `${params.organizationName} has been deleted`,
});

function OrganizationDeletionCompletedEmail({
    organizationName,
    manualCleanup,
    retained,
}: OrganizationDeletionCompletedEmailProps) {
    return (
        <BrandLayout
            preview={`${organizationName} has been deleted from Kodus`}
        >
            <Heading style={baseHeading}>
                Your workspace has been deleted
            </Heading>
            <Text style={baseText}>
                We have removed <strong>{organizationName}</strong> and its data
                from Kodus, and checked every store we keep.
            </Text>
            {manualCleanup.length > 0 && (
                <Section>
                    <Text style={baseText}>
                        Our access to these was already revoked, so remove them
                        on your Git provider yourself:
                    </Text>
                    {manualCleanup.map((item) => (
                        <Text
                            style={mutedText}
                            key={`${item.provider}:${item.target}`}
                        >
                            {item.provider}: {item.target}
                        </Text>
                    ))}
                </Section>
            )}
            {retained.length > 0 && (
                <Section>
                    <Text style={baseText}>
                        What we keep, and for how long:
                    </Text>
                    {retained.map((item) => (
                        <Text style={mutedText} key={item.what}>
                            {item.what}: {item.window}
                        </Text>
                    ))}
                </Section>
            )}
            <Text style={mutedText}>
                Signing up again with the same email creates a new, empty
                workspace.
            </Text>
        </BrandLayout>
    );
}

OrganizationDeletionCompletedEmail.PreviewProps = {
    organizationName: 'Example Workspace',
    manualCleanup: [{ provider: 'GitLab', target: 'webhook on group/project' }],
    retained: [{ what: 'Database backups', window: 'up to 30 days' }],
} satisfies OrganizationDeletionCompletedEmailProps;

export default OrganizationDeletionCompletedEmail;
