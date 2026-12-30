import * as React from 'react';
import { Button, Heading, Section, Text } from 'react-email';
import { EMAIL_FROM } from '../from';
import {
    BrandLayout,
    baseButton,
    baseHeading,
    baseText,
    mutedText,
} from './_layout';

type Props = {
    title: string;
    repoName: string;
    guidance: string;
    scheduled: boolean;
    label?: string;
    ctaUrl: string;
};

export const deepScanEmailMeta = ({
    title,
    repoName,
}: Pick<Props, 'title' | 'repoName'>) => ({
    from: EMAIL_FROM.NOTIFICATIONS,
    subject: `${title} — ${repoName}`,
});

function DeepScanEmail({
    title,
    repoName,
    guidance,
    scheduled,
    label,
    ctaUrl,
}: Props) {
    return (
        <BrandLayout preview={`${repoName} · ${guidance}`}>
            <Heading style={baseHeading}>{title}</Heading>
            <Text style={{ ...mutedText, marginBottom: 4 }}>
                {label ?? (scheduled ? 'Scheduled scan' : 'Manual scan')}
            </Text>
            <Text
                style={{ ...baseText, marginTop: 0, overflowWrap: 'anywhere' }}
            >
                <strong>{repoName}</strong>
            </Text>
            <Text style={baseText}>{guidance}</Text>
            <Section style={{ margin: '24px 0' }}>
                <Button href={ctaUrl} style={baseButton}>
                    View scan
                </Button>
            </Section>
        </BrandLayout>
    );
}
DeepScanEmail.PreviewProps = {
    title: 'Deep Scan completed',
    repoName: 'acme/checkout',
    guidance: 'The results are ready to review in Kodus.',
    scheduled: true,
    ctaUrl: 'https://app.kodus.io/deep-scan',
} satisfies Props;
export default DeepScanEmail;
