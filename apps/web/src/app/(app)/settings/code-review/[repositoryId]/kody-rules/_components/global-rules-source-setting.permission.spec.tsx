/** @jest-environment jsdom */
import { Action, ResourceType } from "@services/permissions/types";
import { renderHook } from "@testing-library/react";
import { usePermissions } from "src/core/providers/permissions.provider";

import { useCanChangeGlobalRuleSources } from "./global-rules-source-setting";

// Only the permission rule is under test; the rest of the setting is not loaded.
jest.mock("@components/system/gate-cta-link", () => ({}));
jest.mock("@components/system/select-repositories", () => ({}));
jest.mock("@components/ui/toaster/use-toast", () => ({}));
jest.mock("@hooks/use-async-action", () => ({}));
jest.mock("@hooks/use-invalidate-queries", () => ({}));
jest.mock("@services/codeManagement/hooks", () => ({}));
jest.mock("@services/kodyRules", () => ({}));
jest.mock("@services/kodyRules/fetch", () => ({}));
jest.mock("@services/kodyRules/hooks", () => ({}));
jest.mock("src/core/providers/selected-team-context", () => ({}));
jest.mock("src/core/providers/auth.provider", () => ({
    useAuth: () => ({ organizationId: "org-1" }),
}));
jest.mock("src/core/providers/permissions.provider", () => ({
    usePermissions: jest.fn(),
}));

const permissions = jest.mocked(usePermissions);
const kodyRulesCreate = (repoId?: string[]) =>
    ({
        [ResourceType.KodyRules]: {
            [Action.Create]: { organizationId: "org-1", repoId },
        },
    }) as any;

describe("useCanChangeGlobalRuleSources", () => {
    it("is false for a grant limited to assigned repositories", () => {
        permissions.mockReturnValue(kodyRulesCreate(["repo-1"]));
        const { result } = renderHook(() => useCanChangeGlobalRuleSources());
        expect(result.current).toBe(false);
    });

    it("is true for a grant that holds the workspace record", () => {
        permissions.mockReturnValue(kodyRulesCreate(["repo-1", "global"]));
        const { result } = renderHook(() => useCanChangeGlobalRuleSources());
        expect(result.current).toBe(true);
    });

    it("is true for a grant on every repository", () => {
        permissions.mockReturnValue(kodyRulesCreate());
        const { result } = renderHook(() => useCanChangeGlobalRuleSources());
        expect(result.current).toBe(true);
    });
});
