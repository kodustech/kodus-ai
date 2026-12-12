import { getOrganizationReleaseTrack } from "@services/organizations/release-track";
import { getRuntimeEntitlement } from "@services/runtime/entitlement";
import { getConnections } from "@services/setup/fetch";
import { isFeatureEnabled } from "src/core/feature-gate/resolver";

import {
    getUsersWithLicense,
    validateOrganizationLicense,
    validateOrganizationWideLicense,
} from "src/features/ee/subscription/_services/billing/fetch";
import { heldSeats } from "src/features/ee/subscription/_utils/held-seats";

import {
    getLayoutData,
    ORGANIZATION_WIDE_PLAN_TIMEOUT_MS,
} from "./get-layout-data";

jest.mock("react", () => ({ ...jest.requireActual("react"), cache: (fn: unknown) => fn }));
// The deep scan's gate reads the session; next-auth is ESM and never loads here.
jest.mock("src/core/config/auth", () => ({ auth: jest.fn(async () => null) }));
jest.mock("@services/organizationParameters/fetch", () => ({ getLLMConfigStatus: jest.fn(async () => ({})) }));
jest.mock("@services/organizations/fetch", () => ({ getOrganizationName: jest.fn(async () => "Org") }));
jest.mock("@services/organizations/release-track", () => ({ getOrganizationReleaseTrack: jest.fn() }));
jest.mock("@services/runtime/entitlement", () => ({ getRuntimeEntitlement: jest.fn() }));
jest.mock("@services/permissions/fetch", () => ({ getPermissions: jest.fn(async () => ({})) }));
jest.mock("@services/teams/fetch", () => ({ getTeams: jest.fn(async () => []) }));
jest.mock("@services/setup/fetch", () => ({ getConnections: jest.fn(async () => []) }));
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
    const teamsOfAnotherWorkspace = {
        valid: true,
        subscriptionStatus: "active",
        planType: "teams_managed",
        numberOfLicenses: 40,
    };
    const workspaceSeats = [{ git_id: "primary" }];
    const connectionSeats = [{ git_id: "a" }, { git_id: "b" }];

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
                connectionId ? connectionSeats : workspaceSeats,
        );
        // The selected workspace's Git connections: its primary and conn-2.
        (getConnections as jest.Mock).mockResolvedValue([
            { category: "CODE_MANAGEMENT", connectionId: "conn-1" },
            { category: "CODE_MANAGEMENT", connectionId: "conn-2" },
            { category: "PROJECT_MANAGEMENT" },
        ]);
    });

    it("reads the organization's best plan with no team, and the seats of the connection that bills it", async () => {
        (validateOrganizationWideLicense as jest.Mock).mockResolvedValue(
            teamsOnConnection,
        );

        const data = await getLayoutData("team-1");

        expect(validateOrganizationLicense).toHaveBeenCalledWith({
            teamId: "team-1",
        });
        expect(validateOrganizationWideLicense).toHaveBeenCalledWith({
            signal: expect.any(AbortSignal),
        });
        expect(getUsersWithLicense).toHaveBeenCalledWith({
            teamId: "team-1",
            connectionId: "conn-2",
            signal: expect.any(AbortSignal),
        });
        expect(getConnections).toHaveBeenCalledWith("team-1", {
            signal: expect.any(AbortSignal),
        });
        expect(data.organizationLicense).toBe(free);
        expect(data.organizationWide).toEqual({
            license: teamsOnConnection,
            seats: connectionSeats,
        });
        expect(data.usersWithAssignedLicense).toEqual(workspaceSeats);
    });

    it("gives the selected workspace's seats when its own plan is the best", async () => {
        (validateOrganizationWideLicense as jest.Mock).mockResolvedValue({
            ...free,
        });

        const data = await getLayoutData("team-1");

        expect(data.organizationWide).toEqual({
            license: free,
            seats: workspaceSeats,
        });
        expect(getUsersWithLicense).toHaveBeenCalledTimes(1);
    });

    it("leaves the seats unknown when the best plan is another workspace's", async () => {
        (validateOrganizationWideLicense as jest.Mock).mockResolvedValue(
            teamsOfAnotherWorkspace,
        );

        const data = await getLayoutData("team-1");

        expect(data.organizationWide).toEqual({
            license: teamsOfAnotherWorkspace,
            seats: null,
        });
    });

    it("leaves the seats unknown when the connection belongs to another workspace", async () => {
        // Billing answers a connection's seats under the workspace it is
        // asked for, so another workspace's connection would borrow this
        // workspace's pool.
        (validateOrganizationWideLicense as jest.Mock).mockResolvedValue({
            ...teamsOnConnection,
            connectionId: "conn-of-workspace-b",
        });

        const data = await getLayoutData("team-1");

        expect(data.organizationWide).toEqual({
            license: { ...teamsOnConnection, connectionId: "conn-of-workspace-b" },
            seats: null,
        });
    });

    it("leaves the seats unknown when the workspace's connections cannot be read", async () => {
        (validateOrganizationWideLicense as jest.Mock).mockResolvedValue(
            teamsOnConnection,
        );
        (getConnections as jest.Mock).mockRejectedValue(new Error("down"));

        const data = await getLayoutData("team-1");

        expect(data.organizationWide).toEqual({
            license: teamsOnConnection,
            seats: null,
        });
    });

    it("leaves the seats unknown when the connection's cannot be read", async () => {
        (validateOrganizationWideLicense as jest.Mock).mockResolvedValue(
            teamsOnConnection,
        );
        (getUsersWithLicense as jest.Mock).mockImplementation(
            async ({ connectionId }: { connectionId?: string }) => {
                if (connectionId) throw new Error("down");
                return workspaceSeats;
            },
        );

        const data = await getLayoutData("team-1");

        expect(data.organizationWide).toEqual({
            license: teamsOnConnection,
            seats: null,
        });
    });

    it("leaves the seats unknown, not zero, when the workspace's cannot be read", async () => {
        (validateOrganizationWideLicense as jest.Mock).mockResolvedValue({
            ...free,
        });
        (getUsersWithLicense as jest.Mock).mockRejectedValue(new Error("down"));

        const data = await getLayoutData("team-1");

        expect(data.organizationWide).toEqual({ license: free, seats: null });
        expect(data.usersWithAssignedLicense).toEqual([]);
    });

    it("reports the plan unknown, not absent, when billing does not answer, and the workspace's still loads", async () => {
        (validateOrganizationWideLicense as jest.Mock).mockRejectedValue(
            new Error("down"),
        );

        const data = await getLayoutData("team-1");

        expect(data.organizationWide).toEqual({ license: null, seats: null });
        expect(data.organizationLicense).toBe(free);
    });

    it("gives up on billing past the deadline instead of holding the layout", async () => {
        jest.useFakeTimers();
        // Node's AbortSignal.timeout runs on its own timer, out of Jest's
        // reach: drive the same deadline from a faked one.
        const timeout = jest
            .spyOn(AbortSignal, "timeout")
            .mockImplementation((ms) => {
                const controller = new AbortController();
                setTimeout(
                    () =>
                        controller.abort(
                            new DOMException("timed out", "TimeoutError"),
                        ),
                    ms,
                );
                return controller.signal;
            });
        try {
            (validateOrganizationWideLicense as jest.Mock).mockImplementation(
                ({ signal }: { signal: AbortSignal }) =>
                    new Promise((_resolve, reject) =>
                        signal.addEventListener("abort", () =>
                            reject(signal.reason),
                        ),
                    ),
            );

            const pending = getLayoutData("team-1");
            await jest.advanceTimersByTimeAsync(
                ORGANIZATION_WIDE_PLAN_TIMEOUT_MS,
            );
            const data = await pending;

            expect(timeout).toHaveBeenCalledWith(
                ORGANIZATION_WIDE_PLAN_TIMEOUT_MS,
            );
            expect(data.organizationWide).toEqual({
                license: null,
                seats: null,
            });
        } finally {
            timeout.mockRestore();
            jest.useRealTimers();
        }
    });

    it("does not read it twice on self-hosted, where the install has one license", async () => {
        const selfHosted = jest.requireMock("src/core/utils/self-hosted");
        selfHosted.isSelfHosted = true;
        try {
            const data = await getLayoutData("team-1");

            expect(validateOrganizationWideLicense).not.toHaveBeenCalled();
            expect(data.organizationWide).toBeNull();
        } finally {
            selfHosted.isSelfHosted = false;
        }
    });
});
