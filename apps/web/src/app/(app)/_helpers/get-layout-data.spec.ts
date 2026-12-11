import { getOrganizationReleaseTrack } from "@services/organizations/release-track";
import { getRuntimeEntitlement } from "@services/runtime/entitlement";
import { isFeatureEnabled } from "src/core/feature-gate/resolver";

import {
    getUsersWithLicense,
    validateOrganizationLicense,
    validateOrganizationWideLicense,
} from "src/features/ee/subscription/_services/billing/fetch";
import { heldSeats } from "src/features/ee/subscription/_utils/held-seats";

import { getLayoutData } from "./get-layout-data";

jest.mock("react", () => ({ ...jest.requireActual("react"), cache: (fn: unknown) => fn }));
// The deep scan's gate reads the session; next-auth is ESM and never loads here.
jest.mock("src/core/config/auth", () => ({ auth: jest.fn(async () => null) }));
jest.mock("@services/organizationParameters/fetch", () => ({ getLLMConfigStatus: jest.fn(async () => ({})) }));
jest.mock("@services/organizations/fetch", () => ({ getOrganizationName: jest.fn(async () => "Org") }));
jest.mock("@services/organizations/release-track", () => ({ getOrganizationReleaseTrack: jest.fn() }));
jest.mock("@services/runtime/entitlement", () => ({ getRuntimeEntitlement: jest.fn() }));
jest.mock("@services/permissions/fetch", () => ({ getPermissions: jest.fn(async () => ({})) }));
jest.mock("@services/teams/fetch", () => ({ getTeams: jest.fn(async () => []) }));
jest.mock("src/core/feature-gate/resolver", () => ({ isFeatureEnabled: jest.fn(async () => false) }));
jest.mock("src/features/ee/subscription/_services/billing/fetch", () => ({
    getUsersWithLicense: jest.fn(async () => []),
    validateOrganizationLicense: jest.fn(async () => ({})),
    validateOrganizationWideLicense: jest.fn(async () => null),
}));
jest.mock("src/features/ee/subscription/_utils/held-seats", () => ({ heldSeats: jest.fn(() => 0) }));
jest.mock("src/core/utils/self-hosted", () => ({ isSelfHosted: false }));

describe("the app layout's Kody Runtime flag", () => {
    beforeEach(() => jest.clearAllMocks());

    it.each([
        [{ enabled: true, released: true }, true, false],
        [{ enabled: false, released: true }, false, true],
        [{ enabled: false, released: false }, false, false],
        [{ enabled: false }, false, false],
    ])("comes from the API's entitlement answer, whatever the track: %j is open %s, locked %s", async (answer, shown, locked) => {
        (getOrganizationReleaseTrack as jest.Mock).mockResolvedValue("alpha");
        (getRuntimeEntitlement as jest.Mock).mockResolvedValue(answer);
        const data = await getLayoutData("team-1");
        expect(data.featureFlags.kodyRuntime).toBe(shown);
        expect(data.featureFlags.kodyRuntimeLocked).toBe(locked);
        expect(isFeatureEnabled).not.toHaveBeenCalledWith(expect.objectContaining({ feature: "kody-runtime" }));
    });

    it("is hidden when the entitlement cannot be read, and the rest of the layout still loads", async () => {
        (getOrganizationReleaseTrack as jest.Mock).mockResolvedValue("alpha");
        (getRuntimeEntitlement as jest.Mock).mockRejectedValue(new Error("down"));
        const data = await getLayoutData("team-1");
        expect(data.featureFlags.kodyRuntime).toBe(false);
        expect(data.featureFlags.kodyRuntimeLocked).toBe(false);
        expect(data.organizationName).toBe("Org");
    });

    it("asks the entitlement without waiting for the release track", async () => {
        (getOrganizationReleaseTrack as jest.Mock).mockReturnValue(new Promise(() => {}));
        (getRuntimeEntitlement as jest.Mock).mockResolvedValue({ enabled: true });
        void getLayoutData("team-1");
        await Promise.resolve();
        expect(getRuntimeEntitlement).toHaveBeenCalledTimes(1);
    });
});

describe("the app layout's plans", () => {
    const free = {
        valid: true,
        subscriptionStatus: "active",
        planType: "free_byok",
        numberOfLicenses: 0,
    };
    const teamsOnConnection = {
        valid: true,
        subscriptionStatus: "active",
        planType: "teams_byok",
        numberOfLicenses: 5,
        connectionId: "conn-2",
    };

    beforeEach(() => {
        jest.clearAllMocks();
        (getOrganizationReleaseTrack as jest.Mock).mockResolvedValue("ga");
        (getRuntimeEntitlement as jest.Mock).mockResolvedValue({
            enabled: false,
        });
        (heldSeats as jest.Mock).mockImplementation((users: unknown) => users);
        (validateOrganizationLicense as jest.Mock).mockResolvedValue(free);
        (getUsersWithLicense as jest.Mock).mockImplementation(
            async ({ connectionId }: { connectionId?: string }) =>
                connectionId
                    ? [{ git_id: "a" }, { git_id: "b" }]
                    : [{ git_id: "primary" }],
        );
    });

    it("reads the workspace's plan and the organization's best plan, with the seats of the connection that bills it", async () => {
        (validateOrganizationWideLicense as jest.Mock).mockResolvedValue(
            teamsOnConnection,
        );

        const data = await getLayoutData("team-1");

        expect(validateOrganizationLicense).toHaveBeenCalledWith({
            teamId: "team-1",
        });
        expect(validateOrganizationWideLicense).toHaveBeenCalledWith();
        expect(data.organizationLicense).toBe(free);
        expect(data.organizationWideLicense).toBe(teamsOnConnection);
        expect(getUsersWithLicense).toHaveBeenCalledWith({
            teamId: "team-1",
            connectionId: "conn-2",
        });
        expect(data.organizationWideSeats).toEqual([
            { git_id: "a" },
            { git_id: "b" },
        ]);
        expect(data.usersWithAssignedLicense).toEqual([{ git_id: "primary" }]);
    });

    it("reads no other seats when the best plan is a workspace's own", async () => {
        (validateOrganizationWideLicense as jest.Mock).mockResolvedValue(free);

        const data = await getLayoutData("team-1");

        expect(data.organizationWideLicense).toBe(free);
        expect(data.organizationWideSeats).toBeNull();
        expect(getUsersWithLicense).toHaveBeenCalledTimes(1);
    });

    it("leaves the org-wide plan out when billing does not answer, and the workspace's still loads", async () => {
        (validateOrganizationWideLicense as jest.Mock).mockRejectedValue(
            new Error("down"),
        );

        const data = await getLayoutData("team-1");

        expect(data.organizationWideLicense).toBeNull();
        expect(data.organizationWideSeats).toBeNull();
        expect(data.organizationLicense).toBe(free);
    });

    it("keeps the plan when the connection's seats cannot be read", async () => {
        (validateOrganizationWideLicense as jest.Mock).mockResolvedValue(
            teamsOnConnection,
        );
        (getUsersWithLicense as jest.Mock).mockImplementation(
            async ({ connectionId }: { connectionId?: string }) => {
                if (connectionId) throw new Error("down");
                return [{ git_id: "primary" }];
            },
        );

        const data = await getLayoutData("team-1");

        expect(data.organizationWideLicense).toBe(teamsOnConnection);
        expect(data.organizationWideSeats).toBeNull();
    });

    it("does not read it twice on self-hosted, where the install has one license", async () => {
        const selfHosted = jest.requireMock("src/core/utils/self-hosted");
        selfHosted.isSelfHosted = true;
        try {
            const data = await getLayoutData("team-1");

            expect(validateOrganizationWideLicense).not.toHaveBeenCalled();
            expect(data.organizationWideLicense).toBeNull();
        } finally {
            selfHosted.isSelfHosted = false;
        }
    });
});
