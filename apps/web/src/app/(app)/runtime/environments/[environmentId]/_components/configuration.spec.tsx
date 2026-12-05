/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { render, screen, within } from "@testing-library/react";
import { useEnvironmentConfiguration } from "@services/runtime/configuration.query";
import { EnvironmentConfigurationPanels } from "./configuration";

jest.mock("@services/runtime/configuration.query", () => ({
    useEnvironmentConfiguration: jest.fn(),
}));
jest.mock("@components/ui/toaster/use-toast", () => ({ toast: jest.fn() }));
it("shows effective overrides, write-only state and the exact consumers of a named credential", () => {
    jest.mocked(useEnvironmentConfiguration).mockReturnValue({
        query: {
            data: {
                variables: [
                    {
                        id: "s",
                        name: "API_TOKEN",
                        kind: "secret",
                        scope: "e2e",
                    },
                    {
                        id: "v",
                        name: "REGION",
                        kind: "plain",
                        scope: "app",
                        plainValue: "eu",
                    },
                ],
                inheritedVariables: [
                    {
                        name: "REGION",
                        kind: "plain",
                        scope: "app",
                        plainValue: "us",
                    },
                ],
                inheritedRoles: {},
                shared: [{ name: "VENDOR", hosts: ["vendor.test"] }],
                accounts: [
                    {
                        id: "a",
                        role: "admin",
                        method: "email_password",
                        emailEnv: "TEST_EMAIL",
                        passwordEnv: "TEST_PASSWORD",
                    },
                ],
                canManageCredentials: true,
            },
        },
    } as never);
    render(<EnvironmentConfigurationPanels id="env" canEdit />);
    const secret = screen.getByText("API_TOKEN").closest("tr")!;
    expect(within(secret).getByText("Value set")).toBeVisible();
    expect(
        within(secret).getByRole("button", { name: "Rotate secret" }),
    ).toBeVisible();
    expect(screen.getByText("eu")).toBeVisible();
    expect(screen.queryByText("us")).toBeNull();
    expect(screen.getByText("Org shared")).toBeVisible();
    expect(screen.getByText("E2E ready")).toBeVisible();
    expect(screen.getByText("Agent UI login: Phase 2")).toBeVisible();
});
