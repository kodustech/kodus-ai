import { LicenseService } from './license.service';

/**
 * Cloud LicenseService.consumeTrialReviewCredit talks to the billing
 * microservice. These tests pin the error contract that the review pipeline
 * relies on:
 *   - a billing "allowed:false" body (e.g. credits exhausted) is PROPAGATED
 *     so the caller can surface the real reason, and
 *   - any other failure FAILS CLOSED (allowed:false) so a flaky billing call
 *     can never silently grant a free managed review.
 */
describe('LicenseService.consumeTrialReviewCredit', () => {
    const orgTeam = { organizationId: 'org-1', teamId: 'team-1' } as any;

    const makeService = (post: jest.Mock) => {
        const service = new LicenseService();
        (service as any).licenseRequest = { post };
        return service;
    };

    it('returns the billing result and forwards org/team/usageKey on success', async () => {
        const billingResult = {
            allowed: true,
            trialReviewCreditsRemaining: 4,
            trialReviewCreditsUsed: 1,
        };
        const post = jest.fn().mockResolvedValue(billingResult);
        const service = makeService(post);

        const result = await service.consumeTrialReviewCredit(
            orgTeam,
            'repo-9:42',
        );

        expect(result).toEqual(billingResult);
        expect(post).toHaveBeenCalledWith('trial-review-credit/consume', {
            organizationId: 'org-1',
            teamId: 'team-1',
            usageKey: 'repo-9:42',
        });
    });

    it('propagates a billing allowed:false response (e.g. exhausted credits)', async () => {
        const denied = {
            allowed: false,
            reason: 'TRIAL_REVIEW_CREDITS_EXHAUSTED',
            trialReviewCreditsRemaining: 0,
        };
        const post = jest.fn().mockRejectedValue({ response: { data: denied } });
        const service = makeService(post);

        const result = await service.consumeTrialReviewCredit(orgTeam);

        expect(result).toEqual(denied);
    });

    it('fails closed when billing errors without an allowed:false body', async () => {
        const post = jest.fn().mockRejectedValue(new Error('network down'));
        const service = makeService(post);

        const result = await service.consumeTrialReviewCredit(orgTeam);

        expect(result).toEqual({
            allowed: false,
            reason: 'CONSUME_TRIAL_REVIEW_CREDIT_FAILED',
        });
    });
});

/**
 * startTrial provisions the org trial server-side (the browser used to be the
 * only caller). It must be idempotent and resilient: a 409 means the license
 * already exists (success), transient 5xx/network errors retry, and a
 * non-retriable client error gives up without looping.
 */
describe('LicenseService.startTrial', () => {
    const orgTeam = { organizationId: 'org-1', teamId: 'team-1' } as any;

    const makeService = (post: jest.Mock) => {
        const service = new LicenseService();
        (service as any).licenseRequest = { post };
        return service;
    };

    it('provisions the trial and forwards org/team/byok on success', async () => {
        const post = jest.fn().mockResolvedValue({ id: 'trial-1' });
        const service = makeService(post);

        const result = await service.startTrial(orgTeam, true);

        expect(result).toBe(true);
        expect(post).toHaveBeenCalledTimes(1);
        expect(post).toHaveBeenCalledWith('trial', {
            organizationId: 'org-1',
            teamId: 'team-1',
            byok: true,
        });
    });

    it('treats a 409 (license already exists) as success without retrying', async () => {
        const post = jest
            .fn()
            .mockRejectedValue({ response: { status: 409 } });
        const service = makeService(post);

        const result = await service.startTrial(orgTeam, false);

        expect(result).toBe(true);
        expect(post).toHaveBeenCalledTimes(1);
    });

    it('gives up without retrying on a non-retriable client error', async () => {
        const post = jest
            .fn()
            .mockRejectedValue({ response: { status: 400 } });
        const service = makeService(post);

        const result = await service.startTrial(orgTeam, false);

        expect(result).toBe(false);
        expect(post).toHaveBeenCalledTimes(1);
    });

    it('retries transient 5xx failures and succeeds', async () => {
        jest.useFakeTimers();
        try {
            const post = jest
                .fn()
                .mockRejectedValueOnce({ response: { status: 503 } })
                .mockResolvedValueOnce({ id: 'trial-1' });
            const service = makeService(post);

            const promise = service.startTrial(orgTeam, false);
            await jest.advanceTimersByTimeAsync(1000);
            const result = await promise;

            expect(result).toBe(true);
            expect(post).toHaveBeenCalledTimes(2);
        } finally {
            jest.useRealTimers();
        }
    });

    it('returns false after exhausting retries on persistent failures', async () => {
        jest.useFakeTimers();
        try {
            const post = jest
                .fn()
                .mockRejectedValue({ response: { status: 500 } });
            const service = makeService(post);

            const promise = service.startTrial(orgTeam, false);
            await jest.advanceTimersByTimeAsync(5000);
            const result = await promise;

            expect(result).toBe(false);
            expect(post).toHaveBeenCalledTimes(3);
        } finally {
            jest.useRealTimers();
        }
    });
});

/**
 * Cloud seat revocation. Self-hosted flips a local flag, but the cloud seat
 * store lives in the billing microservice, so the only revoke channel is the
 * assign-license endpoint with an 'inactive' status.
 */
describe('LicenseService.unassignLicenses', () => {
    const orgTeam = { organizationId: 'org-1', teamId: 'team-1' } as any;

    const makeService = (post: jest.Mock) => {
        const service = new LicenseService();
        (service as any).licenseRequest = { post };
        return service;
    };

    it('posts inactive assignments and reports the released seats', async () => {
        const post = jest
            .fn()
            .mockResolvedValue({ successful: [{ git_id: 'git-42' }] });
        const service = makeService(post);

        const result = await service.unassignLicenses(
            orgTeam,
            ['git-42'],
            'GITHUB',
        );

        expect(result).toEqual({ revoked: ['git-42'], failed: [] });
        expect(post).toHaveBeenCalledWith(
            'assign-license',
            expect.objectContaining({
                organizationId: 'org-1',
                teamId: 'team-1',
                users: [
                    expect.objectContaining({
                        gitId: 'git-42',
                        licenseStatus: 'inactive',
                    }),
                ],
            }),
        );
    });

    // The billing service validates every user entry and 400s the whole request
    // when gitTool is missing ("Cada usuario deve ter gitId, gitTool e
    // licenseStatus"), so the provider must always be forwarded, lowercased to
    // match its GitTool enum.
    it('forwards the provider as a lowercased gitTool on every entry', async () => {
        const post = jest.fn().mockResolvedValue({ successful: [] });
        const service = makeService(post);

        await service.unassignLicenses(orgTeam, ['a', 'b'], 'GITHUB');

        const body = post.mock.calls[0][1];
        expect(body.users.map((u: any) => u.gitTool)).toEqual([
            'github',
            'github',
        ]);
    });

    // Billing reloads the org license, decrements its seat counter in memory
    // and saves the row once per request. Five concurrent single-seat revokes
    // left that counter at 3 instead of 0; the same five batched settled at 0.
    it('sends every seat in one request rather than one call per seat', async () => {
        const post = jest.fn().mockResolvedValue({
            successful: [{ git_id: 'a' }, { git_id: 'b' }, { git_id: 'c' }],
        });
        const service = makeService(post);

        await service.unassignLicenses(orgTeam, ['a', 'b', 'c'], 'github');

        expect(post).toHaveBeenCalledTimes(1);
        expect(post.mock.calls[0][1].users).toHaveLength(3);
    });

    it('reports seats billing did not release as failed', async () => {
        const post = jest
            .fn()
            .mockResolvedValue({ successful: [{ git_id: 'a' }] });
        const service = makeService(post);

        expect(
            await service.unassignLicenses(orgTeam, ['a', 'b'], 'github'),
        ).toEqual({ revoked: ['a'], failed: ['b'] });
    });

    it('fails every seat when the billing call throws', async () => {
        const post = jest.fn().mockRejectedValue(new Error('network down'));
        const service = makeService(post);

        expect(
            await service.unassignLicenses(orgTeam, ['a', 'b'], 'github'),
        ).toEqual({ revoked: [], failed: ['a', 'b'] });
    });

    it('short-circuits without calling billing for an empty list', async () => {
        const post = jest.fn();
        const service = makeService(post);

        expect(await service.unassignLicenses(orgTeam, [], 'github')).toEqual({
            revoked: [],
            failed: [],
        });
        expect(post).not.toHaveBeenCalled();
    });

    it('warns with the reason billing gave for each seat it kept', async () => {
        const post = jest.fn().mockResolvedValue({
            successful: [{ git_id: 'a' }],
            failed: [
                {
                    user: { gitId: 'b', gitTool: 'forgejo' },
                    error: 'invalid input value for enum',
                },
            ],
        });
        const service = makeService(post);
        const warn = jest.fn();
        (service as any).logger = { warn, error: jest.fn(), log: jest.fn() };

        expect(
            await service.unassignLicenses(orgTeam, ['a', 'b'], 'FORGEJO'),
        ).toEqual({ revoked: ['a'], failed: ['b'] });
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({
                message: 'Billing refused to release the seats',
                metadata: expect.objectContaining({
                    organizationId: 'org-1',
                    teamId: 'team-1',
                    gitTool: 'forgejo',
                    failedGitIds: ['b'],
                    refusals: [
                        {
                            gitId: 'b',
                            reason: 'invalid input value for enum',
                        },
                    ],
                }),
            }),
        );
    });

    it('does not warn when billing releases every seat', async () => {
        const post = jest.fn().mockResolvedValue({
            successful: [{ git_id: 'a' }],
            failed: [],
        });
        const service = makeService(post);
        const warn = jest.fn();
        (service as any).logger = { warn, error: jest.fn(), log: jest.fn() };

        await service.unassignLicenses(orgTeam, ['a'], 'github');

        expect(warn).not.toHaveBeenCalled();
    });
});

/**
 * Billing answers a refused seat inside a 201, as `failed: [{ user, error }]`.
 * Auto-assign only sees `false`, so the reason has to be logged here or it is
 * lost: an unknown git tool and a full seat pool look the same otherwise.
 */
describe('LicenseService.assignLicense', () => {
    const orgTeam = {
        organizationId: 'org-1',
        teamId: 'team-1',
        integrationId: 'conn-1',
    } as any;

    const makeService = (post: jest.Mock) => {
        const service = new LicenseService();
        const warn = jest.fn();
        (service as any).licenseRequest = { post };
        (service as any).logger = { warn, error: jest.fn(), log: jest.fn() };
        return { service, warn };
    };

    it('assigns the seat with the provider as a lowercased gitTool', async () => {
        const post = jest
            .fn()
            .mockResolvedValue({ successful: [{ git_id: '7' }], failed: [] });
        const { service, warn } = makeService(post);

        expect(await service.assignLicense(orgTeam, '7', 'FORGEJO')).toBe(true);
        expect(post.mock.calls[0][1].users).toEqual([
            { gitId: '7', gitTool: 'forgejo', licenseStatus: 'active' },
        ]);
        expect(warn).not.toHaveBeenCalled();
    });

    it('returns false and warns with the reason when billing refuses the seat', async () => {
        const post = jest.fn().mockResolvedValue({
            successful: [],
            failed: [
                {
                    user: { gitId: '7', gitTool: 'forgejo' },
                    error: 'invalid input value for enum billing.user_licenses_git_tool_enum: "forgejo"',
                },
            ],
        });
        const { service, warn } = makeService(post);

        expect(await service.assignLicense(orgTeam, '7', 'FORGEJO')).toBe(
            false,
        );
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({
                message: 'Billing refused the seat',
                metadata: expect.objectContaining({
                    organizationId: 'org-1',
                    teamId: 'team-1',
                    integrationId: 'conn-1',
                    userGitId: '7',
                    gitTool: 'forgejo',
                    refusals: [
                        {
                            gitId: '7',
                            reason: 'invalid input value for enum billing.user_licenses_git_tool_enum: "forgejo"',
                        },
                    ],
                }),
            }),
        );
    });

    it('returns false without a refusal warn when the billing call throws', async () => {
        const post = jest.fn().mockRejectedValue(new Error('network down'));
        const { service, warn } = makeService(post);

        expect(await service.assignLicense(orgTeam, '7', 'github')).toBe(false);
        expect(warn).not.toHaveBeenCalled();
    });
});

describe('LicenseService.getAllUsersEverWithLicense', () => {
    const orgTeam = { organizationId: 'org-1', teamId: 'team-1' } as any;

    const makeService = (get: jest.Mock) => {
        const service = new LicenseService();
        (service as any).licenseRequest = { get };
        return service;
    };

    // Billing's users-with-license filters on licenseStatus = ACTIVE and
    // returns bare { git_id } rows, so everything it reports is active and no
    // extra query param can surface revoked seats.
    it('marks every seat billing returns as active', async () => {
        const get = jest
            .fn()
            .mockResolvedValue([{ git_id: 'a' }, { git_id: 'b' }]);
        const service = makeService(get);

        expect(await service.getAllUsersEverWithLicense(orgTeam)).toEqual([
            { git_id: 'a', status: 'active' },
            { git_id: 'b', status: 'active' },
        ]);
        expect(get).toHaveBeenCalledWith('users-with-license', {
            params: { organizationId: 'org-1', teamId: 'team-1' },
        });
    });

    it('returns an empty list when the billing call fails', async () => {
        const get = jest.fn().mockRejectedValue(new Error('network down'));
        const service = makeService(get);

        expect(await service.getAllUsersEverWithLicense(orgTeam)).toEqual([]);
    });
});

describe('LicenseService — prepaid credits', () => {
    const orgTeam = { organizationId: 'org-1', teamId: 'team-1' } as any;
    const makeService = (get: jest.Mock = jest.fn(), post: jest.Mock = jest.fn()) => {
        const service = new LicenseService();
        (service as any).licenseRequest = { get, post };
        return service;
    };

    it('getCreditBalance forwards org/team and returns the billing payload', async () => {
        const payload = { balanceUsd: 42.5, lowThresholdUsd: 5, packsUsd: [20, 50] };
        const get = jest.fn().mockResolvedValue(payload);
        const service = makeService(get);
        await expect(service.getCreditBalance(orgTeam)).resolves.toEqual(payload);
        expect(get).toHaveBeenCalledWith('credits/balance', {
            params: { organizationId: 'org-1', teamId: 'team-1' },
        });
    });

    it('getCreditBalance returns null on transport failure (callers fail open)', async () => {
        const service = makeService(jest.fn().mockRejectedValue(new Error('ECONNREFUSED')));
        await expect(service.getCreditBalance(orgTeam)).resolves.toBeNull();
    });

    it('listCreditLedger unwraps entries and joins the type filter', async () => {
        const get = jest.fn().mockResolvedValue({ entries: [{ id: 'e1' }] });
        const service = makeService(get);
        await expect(
            service.listCreditLedger(orgTeam, { limit: 10, types: ['debit', 'purchase'] }),
        ).resolves.toEqual([{ id: 'e1' }]);
        expect(get).toHaveBeenCalledWith('credits/ledger', {
            params: expect.objectContaining({ limit: 10, types: 'debit,purchase' }),
        });
    });

    it('debitCredits posts the batch and PROPAGATES a failure (the sweep retries)', async () => {
        const result = { applied: 2, skipped: 0, appliedUsd: 0.5, balanceUsd: 9.5, lowBalance: false, exhausted: false };
        const post = jest.fn().mockResolvedValue(result);
        const service = makeService(jest.fn(), post);
        const entries = [{ usageKey: 'span:1', amountUsd: 0.25 }, { usageKey: 'span:2', amountUsd: 0.25 }];
        await expect(service.debitCredits(orgTeam, entries)).resolves.toEqual(result);
        expect(post).toHaveBeenCalledWith('credits/debit', {
            organizationId: 'org-1',
            teamId: 'team-1',
            entries,
        });

        const failing = makeService(jest.fn(), jest.fn().mockRejectedValue(new Error('503')));
        await expect(failing.debitCredits(orgTeam, entries)).rejects.toThrow('503');
    });

    it('createCreditCheckout returns the quote+url, null on failure', async () => {
        const quote = { url: 'https://checkout.stripe.com/x', creditUsd: 100, chargeUsd: 107, markupPct: 7 };
        const service = makeService(jest.fn(), jest.fn().mockResolvedValue(quote));
        await expect(service.createCreditCheckout(orgTeam, 100)).resolves.toEqual(quote);

        const failing = makeService(jest.fn(), jest.fn().mockRejectedValue(new Error('400')));
        await expect(failing.createCreditCheckout(orgTeam, 100)).resolves.toBeNull();
    });
});

/**
 * A failed license read must not look like "this org has no license": the
 * pipeline turns `{ valid: false }` into the trial-ended comment. Transient
 * failures (5xx, transport timeouts, rate limits, no answer at all) are marked
 * `unavailable` so the caller can say "the subscription check is unavailable,
 * retry", while a real client-error answer keeps the old contract.
 *
 * The boundary assertions sit in the same case as the fix on purpose: a test
 * added with a fix must fail on the previous revision, where every failure
 * collapsed to `{ valid: false }`.
 */
describe('LicenseService.validateOrganizationLicense', () => {
    const orgTeam = { organizationId: 'org-1', teamId: 'team-1' } as any;

    const makeService = (get: jest.Mock) => {
        const service = new LicenseService();
        (service as any).licenseRequest = { get };
        return service;
    };

    const validate = (error: unknown) =>
        makeService(jest.fn().mockRejectedValue(error)).validateOrganizationLicense(
            orgTeam,
        );

    it('marks an unanswered read as unavailable while an answered failure stays invalid', async () => {
        const unanswered = [
            { response: { status: 500 } },
            { response: { status: 503 } },
            { response: { status: 408 } },
            { response: { status: 425 } },
            { response: { status: 499 } },
            { response: { status: 429 } },
            new Error('socket hang up'),
        ];

        for (const error of unanswered) {
            await expect(validate(error)).resolves.toEqual({
                valid: false,
                unavailable: true,
            });
        }

        for (const error of [
            { response: { status: 401 } },
            { response: { status: 404 } },
        ]) {
            await expect(validate(error)).resolves.toEqual({ valid: false });
        }

        const body = { valid: true, subscriptionStatus: 'trial' };
        await expect(
            makeService(jest.fn().mockResolvedValue(body))
                .validateOrganizationLicense(orgTeam),
        ).resolves.toEqual(body);
    });
});
