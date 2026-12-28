import { UserRole } from "src/core/enums";

import { mustWaitForOwner, WAITING_FOR_OWNER_PATH } from "./setup-access";

describe("mustWaitForOwner", () => {
    it("lets the owner run the setup", () => {
        expect(
            mustWaitForOwner(UserRole.OWNER, "/setup/creating-workspace"),
        ).toBe(false);
    });

    it.each([
        UserRole.CONTRIBUTOR,
        UserRole.REPO_ADMIN,
        UserRole.BILLING_MANAGER,
    ])("sends a %s away from the setup steps", (role) => {
        expect(mustWaitForOwner(role, "/setup/creating-workspace")).toBe(true);
        expect(mustWaitForOwner(role, "/setup")).toBe(true);
    });

    it("lets anyone else stay on the waiting page and the MCP callback", () => {
        const role = UserRole.CONTRIBUTOR;
        expect(mustWaitForOwner(role, WAITING_FOR_OWNER_PATH)).toBe(false);
        expect(mustWaitForOwner(role, "/setup/mcp/oauth")).toBe(false);
        expect(mustWaitForOwner(role, "/setup/mcp/oauth/github")).toBe(false);
    });

    it("leaves a session without a role to the existing flow", () => {
        expect(mustWaitForOwner(undefined, "/setup")).toBe(false);
    });
});
