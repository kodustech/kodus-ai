/**
 * requestTrialExtension goes through the API (/license/trial-extension-request),
 * which owns the Discord webhook secret and resolves org/user from the JWT.
 * The client only sends teamId + the form fields, and failures must surface
 * honestly (no fake success when the channel is down or unconfigured).
 */

const authorizedFetchMock = jest.fn();
jest.mock("@services/fetch", () => ({
    authorizedFetch: (...args: unknown[]) => authorizedFetchMock(...args),
}));
jest.mock("src/core/utils/helpers", () => ({
    pathToApiUrl: (p: string) => `API${p}`,
}));

// fetch.ts pulls these in at module scope for sibling functions; stub them
// so importing the module under test stays isolated.
const billingRequestMock = jest.fn();
jest.mock("./utils", () => ({
    billingFetch: jest.fn(),
    billingRequest: (...args: unknown[]) => billingRequestMock(...args),
}));
jest.mock("@services/organizations/fetch", () => ({
    getOrganizationId: jest.fn().mockResolvedValue("org-1"),
}));
jest.mock("src/core/utils/self-hosted", () => ({ isSelfHosted: false }));

describe("requestTrialExtension", () => {
    beforeEach(() => {
        authorizedFetchMock.mockReset();
    });

    it("posts teamId + form fields to the API trial-extension endpoint", async () => {
        authorizedFetchMock.mockResolvedValue({ success: true });
        const { requestTrialExtension } = await import("./fetch");

        const result = await requestTrialExtension({
            teamId: "team-1",
            request: {
                teamSize: 12,
                message: "Evaluating for the platform team",
            },
        });

        expect(result).toEqual({ success: true });

        const [url, config] = authorizedFetchMock.mock.calls[0];
        expect(url).toBe("API/license/trial-extension-request");
        expect(config.method).toBe("POST");
        expect(JSON.parse(config.body)).toEqual({
            teamId: "team-1",
            teamSize: 12,
            message: "Evaluating for the platform team",
        });
        // The secret-bearing org/user context is resolved server-side.
        expect(config.body).not.toContain("organizationId");
    });

    it("fails honestly when the API reports the channel is unconfigured", async () => {
        authorizedFetchMock.mockResolvedValue({
            success: false,
            message: "Trial request channel is not configured yet.",
        });
        const { requestTrialExtension } = await import("./fetch");

        const result = await requestTrialExtension({
            teamId: "team-1",
            request: {},
        });

        expect(result.success).toBe(false);
        expect(result.message).toMatch(/not configured/i);
    });

    it("does not fake success when the request throws", async () => {
        authorizedFetchMock.mockRejectedValue(new Error("network down"));
        const { requestTrialExtension } = await import("./fetch");

        const result = await requestTrialExtension({
            teamId: "team-1",
            request: {},
        });

        expect(result.success).toBe(false);
    });
});

describe("updateCreditAutoTopUp monthly cap contract", () => {
    it.each([100, 0, null, undefined])(
        "forwards the cap %p without changing its meaning",
        async (monthlyLimitUsd) => {
            billingRequestMock.mockResolvedValue({ monthlyLimitUsd });
            const { updateCreditAutoTopUp } = await import("./fetch");
            const result = await updateCreditAutoTopUp({
                teamId: "team-1",
                enabled: true,
                monthlyLimitUsd,
            });
            expect(billingRequestMock).toHaveBeenLastCalledWith(
                "credits/auto-topup",
                {
                    method: "POST",
                    body: {
                        organizationId: "org-1",
                        teamId: "team-1",
                        enabled: true,
                        monthlyLimitUsd,
                    },
                },
            );
            expect(result).toEqual({ monthlyLimitUsd });
        },
    );
});

describe("getTrialTerms", () => {
    const billingFetchMock = () =>
        jest.requireMock("./utils").billingFetch as jest.Mock;

    beforeEach(() => billingFetchMock().mockReset());

    it("returns billing's length and included reviews for a new trial", async () => {
        billingFetchMock().mockResolvedValue({
            trialDays: 7,
            trialReviewCreditsIncluded: 5,
        });
        const { getTrialTerms } = await import("./fetch");

        await expect(getTrialTerms()).resolves.toEqual({
            trialDays: 7,
            trialReviewCreditsIncluded: 5,
        });
        expect(billingFetchMock()).toHaveBeenCalledWith("trial-terms");
    });

    it("returns null on self-hosted without asking billing", async () => {
        // fetch.ts reads the flag at call time, so flipping the mocked
        // module's export is enough.
        const selfHosted = jest.requireMock("src/core/utils/self-hosted");
        selfHosted.isSelfHosted = true;
        try {
            const { getTrialTerms } = await import("./fetch");

            await expect(getTrialTerms()).resolves.toBeNull();
            expect(billingFetchMock()).not.toHaveBeenCalled();
        } finally {
            selfHosted.isSelfHosted = false;
        }
    });

    it.each([
        [
            "billing predates the route (404)",
            () =>
                billingFetchMock().mockRejectedValue(
                    Object.assign(new Error("404"), { statusCode: 404 }),
                ),
        ],
        [
            "a number is missing",
            () => billingFetchMock().mockResolvedValue({ trialDays: 7 }),
        ],
    ])(
        "returns null when %s, so no number is guessed",
        async (_label, arrange) => {
            arrange();
            const { getTrialTerms } = await import("./fetch");

            await expect(getTrialTerms()).resolves.toBeNull();
        },
    );

    it.each([
        ["a 5xx", Object.assign(new Error("503"), { statusCode: 503 })],
        ["a network failure", new Error("Network error: fetch failed")],
    ])("throws on %s, so the query retries", async (_label, error) => {
        billingFetchMock().mockRejectedValue(error);
        const { getTrialTerms } = await import("./fetch");

        await expect(getTrialTerms()).rejects.toBe(error);
    });
});

describe("the license reads", () => {
    const billingFetchMock = () =>
        jest.requireMock("./utils").billingFetch as jest.Mock;

    beforeEach(() => {
        billingFetchMock().mockReset();
        authorizedFetchMock.mockReset();
    });

    it("asks billing for the organization's plan with no team, so a plan bought for any Git connection counts", async () => {
        const answer = {
            valid: true,
            subscriptionStatus: "active",
            planType: "teams_byok",
            numberOfLicenses: 5,
            connectionId: "conn-2",
        };
        billingFetchMock().mockResolvedValue(answer);
        const { validateOrganizationWideLicense } = await import("./fetch");

        await expect(validateOrganizationWideLicense()).resolves.toBe(answer);
        const [path, config] = billingFetchMock().mock.calls[0];
        expect(path).toBe("validate-org-license");
        // Billing answers org-wide only when neither a team nor a connection
        // is sent; undefined params are dropped from the query.
        expect(config.params).toEqual({
            organizationId: "org-1",
            teamId: undefined,
            connectionId: undefined,
        });
    });

    it("hands the caller's deadline to the request", async () => {
        billingFetchMock().mockResolvedValue({ valid: true });
        const { validateOrganizationWideLicense } = await import("./fetch");
        const signal = new AbortController().signal;

        await validateOrganizationWideLicense({ signal });
        expect(billingFetchMock().mock.calls[0][1].signal).toBe(signal);
    });

    it("lists a workspace's Git connections from billing, under the team", async () => {
        const answer = {
            primaryConnectionId: "conn-1",
            connections: [{ connectionId: "conn-2" }],
        };
        billingFetchMock().mockResolvedValue(answer);
        const { getWorkspaceConnectionLicenses } = await import("./fetch");
        const signal = new AbortController().signal;

        await expect(
            getWorkspaceConnectionLicenses({ teamId: "team-1", signal }),
        ).resolves.toBe(answer);
        expect(billingFetchMock()).toHaveBeenCalledWith("connections", {
            params: { organizationId: "org-1", teamId: "team-1" },
            signal,
        });
    });

    it("still asks for the workspace's plan when given a team", async () => {
        billingFetchMock().mockResolvedValue({ valid: true });
        const { validateOrganizationLicense } = await import("./fetch");

        await validateOrganizationLicense({ teamId: "team-1" });
        expect(billingFetchMock().mock.calls[0][1].params).toEqual({
            organizationId: "org-1",
            teamId: "team-1",
            connectionId: undefined,
        });
    });

    it("reads the install's license key on self-hosted, as the workspace read does", async () => {
        const selfHosted = jest.requireMock("src/core/utils/self-hosted");
        selfHosted.isSelfHosted = true;
        try {
            authorizedFetchMock.mockResolvedValue({
                valid: true,
                subscriptionStatus: "licensed-self-hosted",
                planType: "enterprise",
                numberOfLicenses: 50,
            });
            const { validateOrganizationWideLicense } = await import("./fetch");

            const signal = new AbortController().signal;
            await expect(
                validateOrganizationWideLicense({ signal }),
            ).resolves.toEqual({
                valid: true,
                subscriptionStatus: "licensed-self-hosted",
                planType: "enterprise",
                numberOfLicenses: 50,
                expiresAt: undefined,
            });
            expect(authorizedFetchMock).toHaveBeenCalledWith(
                "API/license/org-status",
                { signal },
            );
            expect(billingFetchMock()).not.toHaveBeenCalled();
        } finally {
            selfHosted.isSelfHosted = false;
        }
    });
});
