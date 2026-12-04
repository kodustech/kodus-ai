import * as React from 'react';
import { Heading, Link, Section, Text } from 'react-email';

import { EMAIL_FROM } from '../from';
import { BrandLayout, baseHeading, baseText, mutedText } from './_layout';

export type KodyRulesAutoPauseDigestEmailProps = {
    rules: Array<{
        title: string;
        /** Repository name, or "Global" / "All repositories". */
        scopeLabel: string;
        reason: string;
        url: string;
        resumed: boolean;
        state: 'ignored' | 'noisy' | 'unused';
    }>;
    settingsUrl: string;
    /** Every automatic pause, resumed and deleted rules included. */
    historyUrl: string;
};

export const kodyRulesAutoPauseDigestEmailMeta = (params: {
    count: number;
}) => ({
    from: EMAIL_FROM.NOTIFICATIONS,
    subject: `${params.count} Kody ${
        params.count === 1 ? 'rule was' : 'rules were'
    } paused since the last digest`,
});

const ruleTitle: React.CSSProperties = {
    ...baseText,
    margin: '0 0 4px',
};

const ruleDetail: React.CSSProperties = {
    ...mutedText,
    margin: '0 0 16px',
};

const groupHeading: React.CSSProperties = {
    ...baseText,
    fontWeight: 600,
    margin: '24px 0 8px',
};

const REASONS = [
    { state: 'ignored', label: 'Ignored' },
    { state: 'noisy', label: 'Noisy' },
    { state: 'unused', label: 'Unused' },
] as const;

/** A large run would make the email unreadable; the rest are counted. */
const MAX_RULES_PER_REASON = 50;

function KodyRulesAutoPauseDigestEmail({
    rules,
    settingsUrl,
    historyUrl,
}: KodyRulesAutoPauseDigestEmailProps) {
    const count = rules.length;
    return (
        <BrandLayout
            preview={`${count} Kody ${
                count === 1 ? 'rule was' : 'rules were'
            } paused because ${count === 1 ? 'it was' : 'they were'} ignored, downvoted or unused.`}
        >
            <Heading style={baseHeading}>
                {count === 1
                    ? 'A Kody rule was paused since the last digest'
                    : `${count} Kody rules were paused since the last digest`}
            </Heading>
            <Text style={baseText}>
                Kody pauses a rule when developers keep ignoring or downvoting
                what it flags, and a rule Kody wrote when it flags nothing for
                30 days. A paused rule is skipped on new reviews. Open a rule to
                see its numbers and resume it.
            </Text>
            {REASONS.map(({ state, label }) => {
                const group = rules.filter(
                    (rule) => (rule.state ?? 'ignored') === state,
                );
                if (!group.length) return null;
                const hidden = group.length - MAX_RULES_PER_REASON;
                return (
                    <Section key={state} style={{ margin: '16px 0' }}>
                        <Text style={groupHeading}>
                            {`${label} (${group.length})`}
                        </Text>
                        {group.slice(0, MAX_RULES_PER_REASON).map((rule, i) => (
                            <React.Fragment key={i}>
                                <Text style={ruleTitle}>
                                    <Link href={rule.url}>
                                        <strong>{rule.title}</strong>
                                    </Link>{' '}
                                    · {rule.scopeLabel}
                                    {rule.resumed ? ' · Already resumed' : ''}
                                </Text>
                                <Text style={ruleDetail}>{rule.reason}</Text>
                            </React.Fragment>
                        ))}
                        {hidden > 0 && (
                            <Text style={ruleDetail}>
                                {`and ${hidden} more. `}
                                <Link href={historyUrl}>
                                    See every automatic pause
                                </Link>
                            </Text>
                        )}
                    </Section>
                );
            })}
            <Text style={mutedText}>
                Automatic pausing is controlled by the &quot;Pause ignored,
                noisy and unused rules&quot; setting in{' '}
                <Link href={settingsUrl}>Kody Rules settings</Link>.
            </Text>
        </BrandLayout>
    );
}

KodyRulesAutoPauseDigestEmail.PreviewProps = {
    rules: [
        {
            title: 'No console.log in production',
            scopeLabel: 'acme/api',
            reason: 'Ignored: 2 of 14 suggestions implemented in the last 30 days.',
            url: 'https://app.kodus.io/settings/code-review/1/kody-rules?rule=r-1',
            resumed: false,
            state: 'ignored',
        },
        {
            title: 'Prefer early returns',
            scopeLabel: 'All repositories',
            reason: 'Noisy: 5 👎 and 1 👍 on 20 suggestions in the last 30 days.',
            url: 'https://app.kodus.io/settings/code-review/global/kody-rules?rule=r-2',
            resumed: true,
            state: 'noisy',
        },
        {
            title: 'Wrap repository calls in a transaction',
            scopeLabel: 'acme/api',
            reason: 'Unused: sent to reviews but flagged nothing in the last 34 days.',
            url: 'https://app.kodus.io/settings/code-review/1/kody-rules?rule=r-3',
            resumed: false,
            state: 'unused',
        },
    ],
    settingsUrl: 'https://app.kodus.io/settings/code-review/global/kody-rules',
    historyUrl:
        'https://app.kodus.io/settings/code-review/global/kody-rules?autoPauseHistory=1',
} satisfies KodyRulesAutoPauseDigestEmailProps;

export default KodyRulesAutoPauseDigestEmail;
