import { renderToStaticMarkup } from 'react-dom/server';

import { NotificationEvent } from '../../../domain/catalog/events';
import {
    EMAIL_TEMPLATE_REGISTRY,
    normaliseRuleList,
} from './email-template.registry';

describe('EMAIL_TEMPLATE_REGISTRY', () => {
    const CTX = { webUrl: 'https://app.example.com' };

    /**
     * Representative payloads — minimum fields the email builders need.
     * SYSTEM-only events that aren't email-bearing are excluded.
     */
    const EMAIL_PAYLOADS: Partial<
        Record<NotificationEvent, Record<string, unknown>>
    > = {
        [NotificationEvent.AUTH_EMAIL_CONFIRMATION]: {
            token: 't',
            organizationName: 'Acme',
        },
        [NotificationEvent.AUTH_FORGOT_PASSWORD]: { token: 't' },
        [NotificationEvent.TEAM_MEMBER_INVITED]: {
            user: {
                teamMember: [{ name: 'Alex', team: { name: 'Engineering' } }],
            },
            inviterEmail: 'jane@acme.com',
            inviteLink: 'https://example.com/i/x',
        },
        [NotificationEvent.KODY_RULES_GENERATED]: {
            rules: ['rule-a', 'rule-b'],
            organizationName: 'Acme',
        },
        [NotificationEvent.SSO_DOMAIN_VERIFICATION]: {
            token: 't',
            domain: 'acme.com',
            organizationName: 'Acme',
        },
        [NotificationEvent.ORG_REPORT]: {
            props: {
                recipientName: 'David',
                company: 'Acme',
                startDate: '2026-05-01',
                endDate: '2026-05-31',
                reviews: 100,
                reviewsTrend: 'improved',
                reviewsChangePct: 10,
                implementationRate: 0.46,
                implementationRateTrend: 'improved',
                implementationRatePpChange: 4,
                suggestionsImplemented: 120,
                criticalImplemented: 7,
                prCycleTimeHours: 20,
                prCycleTimeTrend: 'improved',
                prCycleTimeChangePct: -5,
                implementationRateEvolution: [],
                repoRanking: [],
                highlights: [],
                rulesNeedingAttention: [],
                rulesNeedingAttentionMore: 0,
                cockpitLink: 'https://app.kodus.io/cockpit',
            },
        },
        [NotificationEvent.REPO_REPORT]: {
            props: {
                recipientName: 'Sam',
                company: 'Acme',
                startDate: '2026-06-01',
                endDate: '2026-06-15',
                sections: [],
                cockpitLink: 'https://app.kodus.io/cockpit',
            },
        },
        [NotificationEvent.ORG_MEMBER_REMOVED]: {
            removedUser: { name: 'Alex', email: 'alex@a.com' },
            organizationName: 'Acme',
            removedBy: 'jane@acme.com',
        },
        [NotificationEvent.DEEP_SCAN_ADVISORIES]: {
            ids: ['ID-1', 'ID-2'],
            scanId: 'scan-1',
            repoName: 'acme/api',
            scheduled: false,
            count: 2,
        },
        [NotificationEvent.DEEP_SCAN_COMPLETED]: {
            scanId: 'scan-1',
            repoName: 'acme/api',
            scheduled: false,
        },
        [NotificationEvent.DEEP_SCAN_FAILED]: {
            scanId: 'scan-1',
            repoName: 'acme/api',
            scheduled: false,
        },
        [NotificationEvent.DEEP_SCAN_BUDGET_REACHED]: {
            scanId: 'scan-1',
            repoName: 'acme/api',
            scheduled: false,
        },
        [NotificationEvent.REVIEW_FAILED]: {
            prUrl: 'https://github.com/acme/api/pull/1',
            repoName: 'acme/api',
            reason: 'timeout',
            correlationId: 'c-1',
        },
        [NotificationEvent.IDE_RULES_SYNC_FAILED]: {
            repoName: 'acme/api',
            reason: 'permission denied',
            correlationId: 'c-1',
        },
        [NotificationEvent.BILLING_PAYMENT_FAILED]: {
            amount: 2400,
            currency: 'usd',
            failureReason: 'Card declined',
            nextRetryAt: '2026-03-05T00:00:00Z',
            updatePaymentUrl: 'https://app.kodus.io/billing',
        },
        [NotificationEvent.BILLING_TRIAL_EXPIRING]: {
            daysRemaining: 1,
            trialEndsAt: '2026-03-05T00:00:00Z',
            upgradeUrl: 'https://app.kodus.io/billing',
        },
        [NotificationEvent.BYOK_LLM_ERRORS_THRESHOLD]: {
            provider: 'anthropic',
            errorCount: 14,
            windowStart: '2026-03-05T14:00:00Z',
            windowEnd: '2026-03-05T15:00:00Z',
            sampleError: 'Rate limit exceeded',
        },
        [NotificationEvent.RULE_FILE_REFERENCES_INVALID]: {
            source: 'manual',
            repoName: 'acme/api',
            invalidCount: 1,
            issues: [
                {
                    ruleId: 'r-1',
                    ruleName: 'No console.log',
                    filePath: 'src/logger.ts',
                    reason: 'File not found',
                },
            ],
        },
        [NotificationEvent.REVIEW_AUTO_APPROVED]: {
            prUrl: 'https://github.com/acme/api/pull/1',
            repoName: 'acme/api',
        },
        [NotificationEvent.CODE_HOST_CREDENTIAL_REJECTED]: {
            platform: 'Bitbucket',
            httpStatus: 401,
            repoName: 'acme/api',
            prUrl: 'https://bitbucket.org/acme/api/pull-requests/1',
            integrationId: 'conn-1',
        },
        [NotificationEvent.REVIEW_SKIPPED_NO_LICENSE]: {
            prUrl: 'https://github.com/acme/api/pull/1',
            repoName: 'acme/api',
            ownerContact: 'owner@acme.com',
            authorUsername: 'kodus',
        },
        [NotificationEvent.IDE_RULES_SYNCED]: {
            repoName: 'acme/api',
            rulesCount: 12,
        },
        [NotificationEvent.ORG_ROLE_CHANGED]: {
            affectedUserEmail: 'alex@acme.com',
            previousRole: 'contributor',
            newRole: 'repo_admin',
            organizationName: 'Acme',
            changedBy: 'jane@acme.com',
        },
        [NotificationEvent.KODY_RULES_AUTO_PAUSE_DIGEST]: {
            periodStart: '2026-10-13T09:00:00Z',
            periodEnd: '2026-10-20T09:00:00Z',
            rules: [
                {
                    ruleId: 'r-1',
                    title: 'No console.log',
                    repositoryId: 'repo-1',
                    repositoryName: 'acme/api',
                    state: 'ignored',
                    triggers: 14,
                    implemented: 2,
                    rate: 0.14,
                    thumbsUp: 0,
                    thumbsDown: 0,
                    windowDays: 30,
                    pausedAt: '2026-10-15T06:00:00Z',
                    resumed: false,
                },
                {
                    ruleId: 'r-2',
                    title: 'Use logger',
                    repositoryId: null,
                    state: 'noisy',
                    triggers: 20,
                    implemented: 10,
                    rate: 0.5,
                    thumbsUp: 1,
                    thumbsDown: 5,
                    windowDays: 30,
                    pausedAt: '2026-10-16T06:00:00Z',
                    resumed: true,
                },
            ],
        },
    };

    it.each(Object.keys(EMAIL_PAYLOADS) as NotificationEvent[])(
        '%s: builder returns from/subject/react',
        (event) => {
            const builder = EMAIL_TEMPLATE_REGISTRY[event]!;
            expect(builder).toBeDefined();

            const result = builder(EMAIL_PAYLOADS[event]!, CTX);
            expect(result.from).toEqual(
                expect.objectContaining({ email: expect.any(String) }),
            );
            expect(typeof result.subject).toBe('string');
            expect(result.subject.length).toBeGreaterThan(0);
            expect(result.react).toBeTruthy();
        },
    );

    describe('CODE_HOST_CREDENTIAL_REJECTED', () => {
        it('names the host in the subject and links to the Git settings', () => {
            const result = EMAIL_TEMPLATE_REGISTRY[
                NotificationEvent.CODE_HOST_CREDENTIAL_REJECTED
            ]!(
                EMAIL_PAYLOADS[
                    NotificationEvent.CODE_HOST_CREDENTIAL_REJECTED
                ]!,
                CTX,
            );
            const html = renderToStaticMarkup(result.react);

            expect(result.subject).toBe(
                'Reviews stopped: Bitbucket rejected the credential',
            );
            expect(html).toContain(
                'href="https://app.example.com/settings/git?updateCredential=conn-1"',
            );
            expect(html).toContain('Open Git settings');
            expect(html).not.toContain('Reconnect');
            expect(html).toContain('HTTP 401');
            expect(html).toContain('acme/api');
        });

        it('links an app or OAuth connection to the Git settings, not to a credential update', () => {
            const result = EMAIL_TEMPLATE_REGISTRY[
                NotificationEvent.CODE_HOST_CREDENTIAL_REJECTED
            ]!(
                {
                    ...EMAIL_PAYLOADS[
                        NotificationEvent.CODE_HOST_CREDENTIAL_REJECTED
                    ]!,
                    credentialKind: 'app',
                },
                CTX,
            );
            const html = renderToStaticMarkup(result.react);

            expect(html).toContain(
                'href="https://app.example.com/settings/git"',
            );
            expect(html).not.toContain('updateCredential');
            expect(html).toContain('reconnected in Settings → Git');
        });

        it('counts a notice per connection and per refused repository in its footer', () => {
            const result = EMAIL_TEMPLATE_REGISTRY[
                NotificationEvent.CODE_HOST_CREDENTIAL_REJECTED
            ]!(
                EMAIL_PAYLOADS[
                    NotificationEvent.CODE_HOST_CREDENTIAL_REJECTED
                ]!,
                CTX,
            );
            const html = renderToStaticMarkup(result.react);

            expect(html).toContain(
                'While this lasts you get at most one email a day for the connection, and one a day for each repository it is refused access to.',
            );
        });
    });

    describe('REVIEW_FAILED', () => {
        it('threads repoName into the subject so admins can filter their inbox', () => {
            const result = EMAIL_TEMPLATE_REGISTRY[
                NotificationEvent.REVIEW_FAILED
            ]!(EMAIL_PAYLOADS[NotificationEvent.REVIEW_FAILED]!, CTX);
            expect(result.subject).toContain('acme/api');
        });
    });

    describe('ORG_MEMBER_REMOVED', () => {
        it('threads organizationName into the subject', () => {
            const result = EMAIL_TEMPLATE_REGISTRY[
                NotificationEvent.ORG_MEMBER_REMOVED
            ]!(EMAIL_PAYLOADS[NotificationEvent.ORG_MEMBER_REMOVED]!, CTX);
            expect(result.subject).toContain('Acme');
        });
    });
    describe('KODY_RULES_AUTO_PAUSE_DIGEST', () => {
        const payload = () =>
            EMAIL_PAYLOADS[NotificationEvent.KODY_RULES_AUTO_PAUSE_DIGEST]!;

        it('counts the rules in the subject', () => {
            const result = EMAIL_TEMPLATE_REGISTRY[
                NotificationEvent.KODY_RULES_AUTO_PAUSE_DIGEST
            ]!(payload(), CTX);
            expect(result.subject).toBe(
                '2 Kody rules were paused since the last digest',
            );
        });

        it('links each rule, explains it, and marks the ones already resumed', () => {
            const result = EMAIL_TEMPLATE_REGISTRY[
                NotificationEvent.KODY_RULES_AUTO_PAUSE_DIGEST
            ]!(payload(), CTX);
            const html = renderToStaticMarkup(result.react);

            expect(html).toContain(
                'https://app.example.com/settings/code-review/repo-1/kody-rules?rule=r-1',
            );
            expect(html).toContain(
                'https://app.example.com/settings/code-review/global/kody-rules?rule=r-2',
            );
            expect(html).toContain('acme/api');
            expect(html).toContain('2 of 14 suggestions implemented');
            expect(html).toContain('Already resumed');
        });

        const entry = (i: number, state: string) => ({
            ruleId: `r-${state}-${i}`,
            title: `${state} rule ${i}`,
            repositoryId: 'repo-1',
            repositoryName: 'acme/api',
            state,
            triggers: state === 'unused' ? 0 : 14,
            implemented: state === 'unused' ? 0 : 2,
            rate: 0,
            thumbsUp: 0,
            thumbsDown: 0,
            windowDays: 30,
            pausedAt: '2026-10-15T06:00:00Z',
            resumed: false,
        });
        const render = (rules: unknown[]) =>
            renderToStaticMarkup(
                EMAIL_TEMPLATE_REGISTRY[
                    NotificationEvent.KODY_RULES_AUTO_PAUSE_DIGEST
                ]!({ ...payload(), rules }, CTX).react,
            );

        it('groups the rules by reason, with a count each', () => {
            const html = render([
                entry(1, 'unused'),
                entry(1, 'ignored'),
                entry(2, 'unused'),
            ]);

            expect(html).toContain('Ignored (1)');
            expect(html).toContain('Unused (2)');
            expect(html).not.toContain('Noisy (');
            expect(html.indexOf('Ignored (1)')).toBeLessThan(
                html.indexOf('Unused (2)'),
            );
            expect(html).toContain(
                'Unused: sent to reviews but flagged nothing in the last 30 days.',
            );
            expect(html).toContain('Pause ignored, noisy and unused rules');
        });

        it('lists at most 50 rules per reason and counts the rest', () => {
            const html = render(
                Array.from({ length: 53 }, (_, i) => entry(i, 'unused')),
            );

            expect(html).toContain('Unused (53)');
            expect(html).toContain('unused rule 49');
            expect(html).not.toContain('unused rule 50');
            expect(html).toContain('and 3 more');
            expect(html).toContain(
                'https://app.example.com/settings/code-review/global/kody-rules?autoPauseHistory=1',
            );
        });
    });
});

describe('normaliseRuleList', () => {
    // Regression: the producer sent {title, rule, severity} objects into a
    // template typed `string[]`. React threw "Objects are not valid as a React
    // child" at render, inside the worker, and the delivery retried 5x while
    // the execution sat in `partial_error` — which surfaced in e2e as a review
    // that "completed UNHEALTHY".
    it('reduces rule objects to their title', () => {
        expect(
            normaliseRuleList([
                {
                    title: 'Avoid nested ternaries',
                    rule: '...',
                    severity: 'medium',
                },
                { title: 'Prefer early returns', rule: '...', severity: 'low' },
            ]),
        ).toEqual(['Avoid nested ternaries', 'Prefer early returns']);
    });

    it('passes plain strings through', () => {
        expect(normaliseRuleList(['already a string'])).toEqual([
            'already a string',
        ]);
    });

    it('drops entries it cannot render instead of crashing the email', () => {
        expect(
            normaliseRuleList([
                'keep',
                { rule: 'no title here' },
                null,
                42,
                { title: 123 },
            ]),
        ).toEqual(['keep']);
    });

    // Deliberate, not an oversight: an empty title renders as a blank bullet
    // and would still be counted in the "N new rules" headline. Keeping it out
    // of the list keeps the list and the count telling the same story.
    it('drops empty titles rather than rendering a blank bullet', () => {
        expect(
            normaliseRuleList([
                { title: '' },
                '',
                { title: 'Prefer early returns' },
            ]),
        ).toEqual(['Prefer early returns']);
    });

    it('tolerates a missing or non-array payload', () => {
        expect(normaliseRuleList(undefined)).toEqual([]);
        expect(normaliseRuleList('not an array')).toEqual([]);
    });
});
