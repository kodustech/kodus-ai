/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEnvironmentConfiguration } from "@services/runtime/configuration.query";
import {
    EnvironmentConfigurationPanels,
    parseAccountsBlock,
    parseDotEnv,
} from "./configuration";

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
    expect(screen.getByText("Flows ready")).toBeVisible();
});

it("parses .env lines with comments, export prefixes, quotes, = in values and flags invalid lines", () => {
    const parsed = parseDotEnv(
        [
            "# Comment",
            "",
            "export API_URL='https://api.example.com?a=1&b=2'",
            'BASE64_KEY="abc=="',
            "REGION=us-east-1",
            "REGION=eu-west-1",
            "INVALID LINE",
        ].join("\n"),
    );
    expect(parsed.entries).toEqual([
        { name: "API_URL", value: "https://api.example.com?a=1&b=2" },
        { name: "BASE64_KEY", value: "abc==" },
        { name: "REGION", value: "eu-west-1" },
    ]);
    expect(parsed.invalidLines).toEqual([7]);
});

it("imports a pasted .env block by creating new keys, patching plain keys and rotating secrets", async () => {
    const save = jest.fn().mockResolvedValue(undefined);
    jest.mocked(useEnvironmentConfiguration).mockReturnValue({
        save,
        isPending: false,
        query: {
            data: {
                variables: [
                    {
                        id: "s",
                        name: "API_TOKEN",
                        kind: "secret",
                        scope: "e2e",
                        version: 2,
                    },
                    {
                        id: "v",
                        name: "REGION",
                        kind: "plain",
                        scope: "app",
                        plainValue: "eu",
                        version: 1,
                    },
                ],
                inheritedVariables: [],
                inheritedRoles: {},
                shared: [],
                accounts: [],
                canManageCredentials: true,
            },
        },
    } as never);

    render(<EnvironmentConfigurationPanels id="env" canEdit />);
    fireEvent.click(screen.getByRole("button", { name: "Paste .env" }));
    fireEvent.change(screen.getByLabelText(".env content"), {
        target: {
            value: "NEW_KEY=hello\nREGION=us\nAPI_TOKEN=super-secret",
        },
    });
    expect(
        screen.getByText("3 variables parsed · 1 new · 2 updates"),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Save 3 variables" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(3));
    expect(save).toHaveBeenNthCalledWith(1, {
        path: "/variables",
        method: "POST",
        body: {
            name: "NEW_KEY",
            kind: "plain",
            scope: "both",
            plainValue: "hello",
        },
    });
    expect(save).toHaveBeenNthCalledWith(2, {
        path: "/variables/v",
        method: "PATCH",
        body: {
            name: "REGION",
            kind: "plain",
            scope: "both",
            plainValue: "us",
            version: 1,
        },
    });
    expect(save).toHaveBeenNthCalledWith(3, {
        path: "/variables/s/rotate",
        method: "POST",
        body: { value: "super-secret", version: 2 },
    });
});

it("parses free-text accounts (.env pairs, one-line email/pass, header/token, login cmd)", () => {
    const parsed = parseAccountsBlock(
        [
            "# Comment",
            "E2E_ADMIN_EMAIL=admin@brendi.com",
            "E2E_ADMIN_PASSWORD=secret-pass",
            "E2E_ADMIN_LOGIN_URL=/auth/login",
            "member = member@brendi.com : member-pass",
            "bot = header:Authorization=Bearer tok_123 @ api",
            "sso = cmd: npm run auth:login",
        ].join("\n"),
    );
    expect(parsed.invalidLines).toEqual([]);
    expect(parsed.entries).toEqual([
        {
            role: "member",
            method: "email_password",
            email: "member@brendi.com",
            value: "member-pass",
            loginUrl: "/login",
        },
        {
            role: "bot",
            method: "header_token",
            header: "Authorization",
            scheme: "Bearer",
            service: "api",
            value: "tok_123",
        },
        {
            role: "sso",
            method: "login_command",
            loginCommand: "npm run auth:login",
        },
        {
            role: "admin",
            method: "email_password",
            email: "admin@brendi.com",
            value: "secret-pass",
            loginUrl: "/auth/login",
            emailEnv: "E2E_ADMIN_EMAIL",
            passwordEnv: "E2E_ADMIN_PASSWORD",
        },
    ]);
});

it("saves pasted test accounts from the free-text editor", async () => {
    const save = jest.fn().mockResolvedValue(undefined);
    jest.mocked(useEnvironmentConfiguration).mockReturnValue({
        save,
        isPending: false,
        query: {
            data: {
                variables: [],
                inheritedVariables: [],
                inheritedRoles: {},
                shared: [],
                accounts: [],
                canManageCredentials: true,
            },
        },
    } as never);

    render(<EnvironmentConfigurationPanels id="env" canEdit />);
    fireEvent.click(screen.getByRole("button", { name: "Edit accounts" }));
    fireEvent.change(screen.getByLabelText("Accounts block"), {
        target: {
            value: "E2E_ADMIN_EMAIL=qa@brendi.com\nE2E_ADMIN_PASSWORD=pass123",
        },
    });
    expect(screen.getByText("1 account ready · 1 new · 0 updates")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Save 1 account" }));

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save).toHaveBeenCalledWith({
        path: "/accounts",
        method: "POST",
        body: {
            role: "admin",
            method: "email_password",
            loginUrl: "/login",
            email: "qa@brendi.com",
            emailEnv: "E2E_ADMIN_EMAIL",
            passwordEnv: "E2E_ADMIN_PASSWORD",
            value: "pass123",
        },
    });
});
