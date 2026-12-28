import { NotificationEvent } from '../../../domain/catalog/events';
import { IN_APP_TEMPLATE_REGISTRY } from './in-app-template.registry';

describe('IN_APP_TEMPLATE_REGISTRY', () => {
    /**
     * Representative payloads — minimum fields the registered builders
     * need to render without throwing. Specific event tests below
     * assert the more interesting per-event behaviour (CTA url, count
     * pluralization, etc.).
     */
    const PAYLOADS: Partial<
        Record<NotificationEvent, Record<string, unknown>>
    > = {
        [NotificationEvent.AUTH_EMAIL_CONFIRMATION]: {
            organizationName: 'Acme',
        },
        [NotificationEvent.AUTH_FORGOT_PASSWORD]: {},
        [NotificationEvent.TEAM_MEMBER_INVITED]: {},
        [NotificationEvent.KODY_RULES_GENERATED]: {
            organizationName: 'Acme',
        },
        [NotificationEvent.SSO_DOMAIN_VERIFICATION]: { domain: 'acme.com' },
        [NotificationEvent.ORG_REPORT]: {},
        [NotificationEvent.REPO_REPORT]: {},
        [NotificationEvent.REVIEW_AUTO_APPROVED]: {
            repoName: 'acme/api',
            prUrl: 'https://github.com/acme/api/pull/1',
        },
        [NotificationEvent.REVIEW_FAILED]: {
            repoName: 'acme/api',
            reason: 'timeout',
            prUrl: 'https://github.com/acme/api/pull/1',
        },
        [NotificationEvent.REVIEW_SKIPPED_NO_LICENSE]: {
            repoName: 'acme/api',
            prUrl: 'https://github.com/acme/api/pull/1',
            ownerContact: 'owner@acme.com',
            authorUsername: 'kodus',
        },
        [NotificationEvent.REVIEW_CRITICAL_PROBLEMS]: {
            repoName: 'acme/api',
            prNumber: 1,
            count: 4,
            problems: ['The refund is paid twice.'],
        },
        [NotificationEvent.PROOF_REGRESSION]: {
            repoName: 'acme/api',
            prNumber: 1,
            runId: 'run-1',
        },
        [NotificationEvent.DEEP_SCAN_SERIOUS_PROBLEMS]: {
            repoName: 'acme/api',
            newProblems: 1,
            openCritical: 0,
            openHigh: 2,
        },
        [NotificationEvent.IDE_RULES_SYNCED]: {
            repoName: 'acme/api',
            rulesCount: 12,
        },
        [NotificationEvent.IDE_RULES_SYNC_FAILED]: {
            repoName: 'acme/api',
            reason: 'auth failed',
        },
        [NotificationEvent.ORG_MEMBER_REMOVED]: {
            removedUser: { name: 'Alex', email: 'alex@a.com' },
            organizationName: 'Acme',
        },
        [NotificationEvent.ORG_ROLE_CHANGED]: {
            previousRole: 'contributor',
            newRole: 'owner',
            organizationName: 'Acme',
        },
        [NotificationEvent.BILLING_PAYMENT_FAILED]: {
            amount: 2400,
            currency: 'usd',
            failureReason: 'Card declined',
            updatePaymentUrl: 'https://app.kodus.io/billing',
        },
        [NotificationEvent.BILLING_TRIAL_EXPIRING]: {
            daysRemaining: 7,
            trialEndsAt: '2026-03-12T00:00:00Z',
            upgradeUrl: 'https://app.kodus.io/billing',
        },
        [NotificationEvent.BYOK_LLM_ERRORS_THRESHOLD]: {
            provider: 'anthropic',
            errorCount: 14,
            windowStart: '2026-03-05T14:00:00Z',
            windowEnd: '2026-03-05T15:00:00Z',
            sampleError: 'Rate limit exceeded',
        },
        [NotificationEvent.CODE_HOST_CREDENTIAL_REJECTED]: {
            platform: 'Bitbucket',
            httpStatus: 401,
            repoName: 'acme/api',
        },
        [NotificationEvent.RULE_FILE_REFERENCES_INVALID]: {
            source: 'manual',
            repoName: 'acme/api',
            invalidCount: 3,
            issues: [
                {
                    ruleId: 'r-1',
                    ruleName: 'No console.log',
                    filePath: 'src/logger.ts',
                    reason: 'File not found',
                },
            ],
        },
        [NotificationEvent.KODY_RULES_AUTO_PAUSED]: {
            rules: [
                {
                    ruleId: 'r-1',
                    title: 'No console.log',
                    repositoryId: 'repo-1',
                    state: 'ignored',
                    triggers: 14,
                    implemented: 2,
                    rate: 0.14,
                    thumbsUp: 0,
                    thumbsDown: 0,
                    windowDays: 30,
                    pausedAt: '2026-10-20T06:00:00Z',
                },
            ],
        },
        [NotificationEvent.KODY_RULES_AUTO_PAUSE_DIGEST]: {
            rules: [],
            periodStart: '2026-10-13T09:00:00Z',
            periodEnd: '2026-10-20T09:00:00Z',
        },
    };

    // #1871: "Latest error: Provider returned error" told the owner nothing.
    it('byok.llm_errors_threshold: the latest error carries its HTTP status', () => {
        const { body } = IN_APP_TEMPLATE_REGISTRY[
            NotificationEvent.BYOK_LLM_ERRORS_THRESHOLD
        ]({
            provider: 'open_router',
            errorCount: 5,
            sampleError: 'Rate limit exceeded: free-models-per-day',
            httpStatus: 429,
        });
        expect(body).toContain(
            'Latest error: HTTP 429 — Rate limit exceeded: free-models-per-day',
        );
    });

    it('has a builder registered for every event in NotificationEvent enum', () => {
        for (const event of Object.values(NotificationEvent)) {
            expect(IN_APP_TEMPLATE_REGISTRY[event]).toBeDefined();
        }
    });

    it.each(Object.values(NotificationEvent))(
        '%s: builder returns a non-empty title/body',
        (event) => {
            const builder = IN_APP_TEMPLATE_REGISTRY[event]!;
            const result = builder(PAYLOADS[event] ?? {});
            expect(result.title).toEqual(expect.any(String));
            expect(result.title.length).toBeGreaterThan(0);
            expect(result.body).toEqual(expect.any(String));
            expect(result.body.length).toBeGreaterThan(0);
        },
    );

    it('review.critical_problems: names the first ones and counts the rest', () => {
        const { title, body } = IN_APP_TEMPLATE_REGISTRY[
            NotificationEvent.REVIEW_CRITICAL_PROBLEMS
        ](PAYLOADS[NotificationEvent.REVIEW_CRITICAL_PROBLEMS]);
        expect(title).toBe('4 critical problems in acme/api #1');
        expect(body).toBe('• The refund is paid twice.\nand 3 more');
    });

    describe('integration.code_host_credential_rejected', () => {
        const build = (m: Record<string, unknown>) =>
            IN_APP_TEMPLATE_REGISTRY[
                NotificationEvent.CODE_HOST_CREDENTIAL_REJECTED
            ]!(m);

        it('says reviews on the connection stopped on a 401, and links to the Git settings', () => {
            expect(
                build({
                    platform: 'GitLab',
                    httpStatus: 401,
                    repoName: 'acme/api',
                }),
            ).toEqual({
                title: 'Reviews stopped: GitLab rejected the credential',
                body: 'GitLab answered HTTP 401 when Kody read a pull request in acme/api. Automatic reviews on this connection are skipped until its credential is updated in Settings → Git.',
                ctaUrl: '/settings/git',
            });
        });

        it('scopes a 403 to the repository it was refused on', () => {
            expect(
                build({
                    platform: 'GitHub',
                    httpStatus: 403,
                    repoName: 'acme/api',
                }),
            ).toEqual({
                title: 'Reviews skipped: GitHub refused access to acme/api',
                body: 'GitHub answered HTTP 403 when Kody read a pull request in acme/api. Reviews of acme/api are skipped until the integration can read it again: check the repository access of its token or app, or update its credential in Settings → Git.',
                ctaUrl: '/settings/git',
            });
        });

        it('words a 403 without a repository name', () => {
            expect(build({ platform: 'GitHub', httpStatus: 403 })).toEqual({
                title: 'Reviews skipped: GitHub refused access to a repository',
                body: 'GitHub answered HTTP 403 when Kody read a pull request. Reviews of that repository are skipped until the integration can read it again: check the repository access of its token or app, or update its credential in Settings → Git.',
                ctaUrl: '/settings/git',
            });
        });

        it('does not invent a status it was not given', () => {
            expect(build({ platform: 'GitLab', repoName: 'acme/api' })).toEqual(
                {
                    title: 'Reviews stopped: GitLab rejected the credential',
                    body: 'GitLab refused the credential when Kody read a pull request in acme/api. Automatic reviews on this connection are skipped until its credential is updated in Settings → Git.',
                    ctaUrl: '/settings/git',
                },
            );
        });

        it.each([undefined, 'token'])(
            'links to the credential update of the connection it names (credential %s)',
            (credentialKind) => {
                expect(
                    build({
                        platform: 'GitLab',
                        httpStatus: 401,
                        integrationId: 'conn 1',
                        credentialKind,
                    }).ctaUrl,
                ).toBe('/settings/git?updateCredential=conn%201');
            },
        );

        it('sends an app or OAuth connection refused access to its installation, or to reconnect', () => {
            expect(
                build({
                    platform: 'GitHub',
                    httpStatus: 403,
                    repoName: 'acme/api',
                    integrationId: 'conn-1',
                    credentialKind: 'app',
                }),
            ).toEqual({
                title: 'Reviews skipped: GitHub refused access to acme/api',
                body: 'GitHub answered HTTP 403 when Kody read a pull request in acme/api. Reviews of acme/api are skipped until the integration can read it again: check the repository access of its app installation or of the account it was connected with, or reconnect the integration in Settings → Git.',
                ctaUrl: '/settings/git',
            });
        });

        it('tells an OAuth connection whose grant was rejected to reconnect, not to update a credential', () => {
            expect(
                build({
                    platform: 'GitLab',
                    httpStatus: 401,
                    integrationId: 'conn-1',
                    credentialKind: 'app',
                }),
            ).toEqual({
                title: 'Reviews stopped: GitLab rejected the credential',
                body: 'GitLab answered HTTP 401 when Kody read a pull request. Automatic reviews on this connection are skipped until the integration is reconnected in Settings → Git.',
                ctaUrl: '/settings/git',
            });
        });

        it('does not tell Bitbucket Data Center owners about Cloud API tokens', () => {
            expect(
                build({ platform: 'Bitbucket Data Center', httpStatus: 401 }),
            ).toEqual({
                title: 'Reviews stopped: Bitbucket Data Center rejected the credential',
                body: 'Bitbucket Data Center answered HTTP 401 when Kody read a pull request. Automatic reviews on this connection are skipped until its credential is updated in Settings → Git.',
                ctaUrl: '/settings/git',
            });
        });

        it('tells Bitbucket Cloud owners that API tokens expire', () => {
            expect(
                build({ platform: 'Bitbucket Cloud', httpStatus: 401 }),
            ).toEqual({
                title: 'Reviews stopped: Bitbucket Cloud rejected the credential',
                body: 'Bitbucket Cloud answered HTTP 401 when Kody read a pull request. Automatic reviews on this connection are skipped until its credential is updated in Settings → Git. Bitbucket Cloud API tokens expire after at most a year: create a new one and update the credential with it.',
                ctaUrl: '/settings/git',
            });
        });

        it('gives no Cloud advice when the Bitbucket product is not known', () => {
            expect(build({ platform: 'Bitbucket', httpStatus: 401 })).toEqual({
                title: 'Reviews stopped: Bitbucket rejected the credential',
                body: 'Bitbucket answered HTTP 401 when Kody read a pull request. Automatic reviews on this connection are skipped until its credential is updated in Settings → Git.',
                ctaUrl: '/settings/git',
            });
        });
    });

    describe('review.auto_approved', () => {
        it('exposes prUrl as the CTA', () => {
            const result = IN_APP_TEMPLATE_REGISTRY[
                NotificationEvent.REVIEW_AUTO_APPROVED
            ]!({
                repoName: 'acme/api',
                prUrl: 'https://github.com/acme/api/pull/42',
            });
            expect(result.ctaUrl).toBe('https://github.com/acme/api/pull/42');
        });
    });

    describe('ide.rules_synced', () => {
        it('pluralizes "rule" vs "rules" based on rulesCount', () => {
            const one = IN_APP_TEMPLATE_REGISTRY[
                NotificationEvent.IDE_RULES_SYNCED
            ]!({ repoName: 'r', rulesCount: 1 });
            const many = IN_APP_TEMPLATE_REGISTRY[
                NotificationEvent.IDE_RULES_SYNCED
            ]!({ repoName: 'r', rulesCount: 7 });

            expect(one.body).toContain('1 rule synced');
            expect(many.body).toContain('7 rules synced');
        });
    });

    describe('org.member_removed', () => {
        it('falls back to email when no name is provided', () => {
            const result = IN_APP_TEMPLATE_REGISTRY[
                NotificationEvent.ORG_MEMBER_REMOVED
            ]!({
                removedUser: { email: 'x@y.com' },
                organizationName: 'Acme',
            });
            expect(result.body).toContain('x@y.com');
        });
    });
    describe('kody_rules.auto_paused', () => {
        const entry = (over: Record<string, unknown> = {}) => ({
            ruleId: 'r-1',
            title: 'No console.log',
            repositoryId: 'repo-1',
            directoryId: null,
            state: 'ignored',
            triggers: 14,
            implemented: 2,
            rate: 0.14,
            thumbsUp: 0,
            thumbsDown: 0,
            windowDays: 30,
            pausedAt: '2026-10-20T06:00:00Z',
            ...over,
        });
        const build = (rules: unknown[]) =>
            IN_APP_TEMPLATE_REGISTRY[NotificationEvent.KODY_RULES_AUTO_PAUSED]!(
                {
                    rules,
                },
            );

        it('one rule: names it, says why, and opens it', () => {
            const result = build([entry()]);
            expect(result.title).toBe('Kody rule paused: No console.log');
            expect(result.body).toContain(
                '2 of 14 suggestions implemented in the last 30 days',
            );
            expect(result.ctaUrl).toBe(
                '/settings/code-review/repo-1/kody-rules?rule=r-1',
            );
        });

        it('a noisy rule is explained by its downvotes', () => {
            const result = build([
                entry({
                    state: 'noisy',
                    thumbsDown: 5,
                    thumbsUp: 1,
                    triggers: 20,
                }),
            ]);
            expect(result.body).toContain(
                '5 👎 and 1 👍 on 20 suggestions in the last 30 days',
            );
        });

        it('a rule paused again after a resume is judged since the resume', () => {
            const result = build([
                entry({ sinceResume: true, windowDays: 1, triggers: 10 }),
            ]);
            expect(result.body).toContain(
                '2 of 10 suggestions implemented since it was last resumed',
            );
            expect(result.body).not.toContain('1 days');
        });

        it('an unused rule is explained by its silence', () => {
            const result = build([
                entry({
                    state: 'unused',
                    triggers: 0,
                    implemented: 0,
                    windowDays: 40,
                }),
            ]);
            expect(result.body).toContain(
                'Unused: sent to reviews but flagged nothing in the last 40 days.',
            );
        });

        it('several rules: names every reason a rule can be paused for', () => {
            const result = build([
                entry(),
                entry({ ruleId: 'r-2', title: 'Use logger', state: 'unused' }),
            ]);
            expect(result.body).toContain('ignored, downvoted or unused');
        });

        it('many rules: lists the first 5 and counts the rest', () => {
            const result = build(
                Array.from({ length: 7 }, (_, i) =>
                    entry({ ruleId: `r-${i}`, title: `Rule ${i}` }),
                ),
            );
            expect(result.title).toBe('7 Kody rules paused');
            expect(result.body).toContain(
                'Rule 0, Rule 1, Rule 2, Rule 3, Rule 4 and 2 more.',
            );
            expect(result.body).not.toContain('Rule 5');
        });

        it('several rules: counts and lists them, and opens the auto-pause history', () => {
            const result = build([
                entry(),
                entry({
                    ruleId: 'r-2',
                    title: 'Use logger',
                    repositoryId: 'repo-2',
                }),
            ]);
            expect(result.title).toBe('2 Kody rules paused');
            expect(result.body).toContain('No console.log');
            expect(result.body).toContain('Use logger');
            expect(result.ctaUrl).toBe(
                '/settings/code-review/global/kody-rules?autoPauseHistory=1',
            );
        });
    });
});
