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

it("parses free-text accounts (.env pairs, one-line email/pass, header/token)", () => {
    const parsed = parseAccountsBlock(
        [
            "# Comment",
            "E2E_ADMIN_EMAIL=admin@brendi.com",
            "E2E_ADMIN_PASSWORD=secret-pass",
            "E2E_ADMIN_LOGIN_URL=/auth/login",
            "member = member@brendi.com : member-pass",
            "bot = header:Authorization=Bearer tok_123 @ api",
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

it("no longer accepts login command lines in the paste parser", () => {
    const parsed = parseAccountsBlock(
        ["sso = cmd: npm run auth:login", "member = m@brendi.com : pw"].join("\n"),
    );
    expect(parsed.invalidLines).toEqual([1]);
    expect(parsed.entries.map((e) => e.method)).toEqual(["email_password"]);
});

const accountsView = (accounts: object[]) =>
    jest.mocked(useEnvironmentConfiguration).mockReturnValue({
        save: jest.fn(),
        isPending: false,
        query: {
            data: {
                variables: [],
                inheritedVariables: [],
                inheritedRoles: {},
                shared: [],
                accounts,
                canManageCredentials: true,
            },
        },
    } as never);

const emailRow = (id: string, role: string, extra: object = {}) => ({
    id,
    role,
    method: "email_password",
    email: `${role}@x.com`,
    loginUrl: "/login",
    ...extra,
});

it("shows the learned-login state and consumers on email & password rows", () => {
    accountsView([
        emailRow("a", "learned", {
            login: { state: "learned", at: "2026-12-10T12:00:00.000Z" },
        }),
        emailRow("b", "fresh", { login: { state: "not_learned" } }),
        emailRow("c", "absent"),
        emailRow("d", "broken", {
            emailEnv: "E2E_EMAIL",
            passwordEnv: "E2E_PASSWORD",
            login: { state: "failed", code: "not_signed_in", step: 3 },
        }),
        emailRow("e", "nopw", {
            login: { state: "failed", code: "not_a_password_field", step: 2 },
        }),
        emailRow("f", "cred", {
            login: { state: "failed", code: "credential_unavailable" },
        }),
        emailRow("g", "unread", { login: { state: "unavailable" } }),
        emailRow("h", "first", {
            login: { state: "failed", code: "field_missing", step: 0 },
        }),
    ]);
    render(<EnvironmentConfigurationPanels id="env" canEdit />);
    const row = (role: string) => screen.getByText(role).closest("tr")!;

    const learned = within(row("learned")).getByText("Signed in");
    expect(learned.closest("[title]")).toHaveAttribute(
        "title",
        expect.stringMatching(/^Kody learned the sign-in on Dec \d+, 2026$/),
    );
    expect(within(row("learned")).getByText("Probes")).toBeVisible();

    expect(within(row("fresh")).getByText("Not learned yet")).toBeVisible();
    expect(
        within(row("fresh")).getByText("Not learned yet").closest("[title]"),
    ).toHaveAttribute(
        "title",
        "Kody learns the sign-in on the base side of the first Run whose tests use this role (never on a fork's or a bot's pull request)",
    );
    expect(within(row("absent")).getByText("Not learned yet")).toBeVisible();
    expect(within(row("absent")).queryByText("Saved")).toBeNull();
    expect(within(row("unread")).getByText("Status unavailable")).toBeVisible();
    expect(within(row("unread")).queryByText("Not learned yet")).toBeNull();

    const broken = within(row("broken"));
    expect(broken.getByText("Sign-in failed").closest("[title]")).toHaveAttribute(
        "title",
        "Failed at step 4: the signed-in element never showed.",
    );
    expect(broken.getByText("Probes, Flows")).toBeVisible();
    expect(broken.getByText("Flows ready")).toBeVisible();

    expect(
        within(row("nopw")).getByText("Sign-in failed").closest("[title]"),
    ).toHaveAttribute(
        "title",
        "Failed at step 3: the password went to a field that is not a password field.",
    );
    // The cell counts steps from 0: its first step is the person's step 1, never "the sign-in".
    expect(
        within(row("first")).getByText("Sign-in failed").closest("[title]"),
    ).toHaveAttribute("title", "Failed at step 1: a sign-in field was not found.");
    expect(
        within(row("cred")).getByText("Sign-in failed").closest("[title]"),
    ).toHaveAttribute(
        "title",
        "Failed at the sign-in: the password or email could not be read; save the account again.",
    );
});

it("renders an existing login command row as not used by Runs and offers no login command method for new accounts", () => {
    accountsView([
        { id: "x", role: "sso", method: "login_command", loginCommand: "npm run login" },
    ]);
    render(<EnvironmentConfigurationPanels id="env" canEdit />);
    const row = screen.getByText("sso").closest("tr")!;
    expect(within(row).getByText("Not used by Runs")).toBeVisible();
    expect(within(row).queryByText("Recorded")).toBeNull();
    expect(within(row).getByRole("button", { name: /delete/i })).toBeVisible();
    // It can only be deleted: the API refuses to save a login command again.
    expect(within(row).queryByRole("button", { name: "Edit" })).toBeNull();
    expect(
        within(row).getByText("Not used by Runs").closest("[title]"),
    ).toHaveAttribute(
        "title",
        "Delete it and add an Email & Password account: Kody learns how to sign in",
    );
});

it("refuses to paste over a login command row, and says to delete it and add it as Email & Password", () => {
    accountsView([
        { id: "x", role: "sso", method: "login_command", loginCommand: "npm run login" },
    ]);
    render(<EnvironmentConfigurationPanels id="env" canEdit />);
    fireEvent.click(screen.getByRole("button", { name: "Edit accounts" }));
    fireEvent.change(screen.getByLabelText("Accounts block"), {
        target: { value: "SSO_EMAIL=qa@x.com\nSSO_PASSWORD=pass1234" },
    });
    expect(
        screen.getByText(
            "sso uses a login command: delete it first, then add it as Email & Password",
        ),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Save 1 account" })).toBeDisabled();
});

it("offers only email & password and header / token in the account form, with the new helper text", () => {
    accountsView([emailRow("a", "admin")]);
    render(<EnvironmentConfigurationPanels id="env" canEdit />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const method = screen.getByLabelText("Method") as HTMLSelectElement;
    expect(Array.from(method.options).map((o) => o.text)).toEqual([
        "Email & Password",
        "Header / Token",
    ]);
    expect(
        screen.getByText(
            "Kody signs in with this account when a Run's tests use this role, inside the isolated machine. The password never leaves it.",
        ),
    ).toBeVisible();
});
