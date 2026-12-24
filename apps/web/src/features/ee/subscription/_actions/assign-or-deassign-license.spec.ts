import { assignOrDeassignUserLicenseAction } from "./assign-or-deassign-license";
import { assignOrDeassignUserLicense } from "../_services/billing/fetch";

jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));

jest.mock("src/core/config/auth", () => ({
    auth: jest.fn().mockResolvedValue({
        user: { userId: "user-1", email: "admin@example.com" },
    }),
}));

jest.mock("../_services/billing/fetch", () => ({
    assignOrDeassignUserLicense: jest.fn(),
}));

// What the API answers when asked whether the caller manages billing.
const canAccessMock = jest.fn();
jest.mock("@services/permissions/fetch", () => ({
    canAccess: (...args: unknown[]) => canAccessMock(...args),
}));

const mockedAssign = assignOrDeassignUserLicense as jest.MockedFunction<
    typeof assignOrDeassignUserLicense
>;

describe("assignOrDeassignUserLicenseAction", () => {
    const params = {
        teamId: "team-1",
        user: {
            git_id: "4242",
            git_tool: "github",
            licenseStatus: "active" as const,
        },
    };

    beforeEach(() => canAccessMock.mockResolvedValue(true));
    afterEach(() => jest.clearAllMocks());

    it.each([
        ["says no", () => canAccessMock.mockResolvedValue(false)],
        [
            "does not answer",
            () => canAccessMock.mockRejectedValue(new Error("down")),
        ],
    ])(
        "changes no seat when the API %s to managing billing",
        async (_label, arrange) => {
            jest.spyOn(console, "error").mockImplementation(() => undefined);
            arrange();

            await expect(
                assignOrDeassignUserLicenseAction(params),
            ).rejects.toThrow("FORBIDDEN");

            expect(canAccessMock).toHaveBeenCalledWith("billing", "update");
            expect(mockedAssign).not.toHaveBeenCalled();
        },
    );

    it("surfaces a refusal reported by the billing service as `error`", async () => {
        mockedAssign.mockResolvedValue({
            successful: [],
            error: [{ error: "No seats left" }],
        } as never);

        const result = await assignOrDeassignUserLicenseAction(params);

        expect(result.failures).toEqual([{ error: "No seats left" }]);
    });

    // The self-hosted API names this field `failed`. Reading only `error`
    // made a rejected self-hosted assignment look like a success.
    it("surfaces a refusal reported by the self-hosted API as `failed`", async () => {
        mockedAssign.mockResolvedValue({
            successful: [],
            failed: [{ error: "No seats left" }],
        } as never);

        const result = await assignOrDeassignUserLicenseAction(params);

        expect(result.failures).toEqual([{ error: "No seats left" }]);
    });

    it("reports no failures when the seat is assigned", async () => {
        mockedAssign.mockResolvedValue({
            successful: [{ git_id: "4242" }],
            error: [],
        } as never);

        const result = await assignOrDeassignUserLicenseAction(params);

        expect(result.failures).toEqual([]);
        expect(result.successful).toEqual([{ git_id: "4242" }]);
    });

    it("treats a response carrying neither field as no failure", async () => {
        mockedAssign.mockResolvedValue({ successful: [] } as never);

        const result = await assignOrDeassignUserLicenseAction(params);

        expect(result.failures).toEqual([]);
    });
});
