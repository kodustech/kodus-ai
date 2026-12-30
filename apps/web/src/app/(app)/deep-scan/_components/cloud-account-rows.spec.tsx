/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react";

import { CloudAccountRows } from "./cloud-account-rows";

jest.mock("../../settings/plugins/_components/cloud-account-check", () => ({
    moduleNames: {
        posture: "Storage settings",
        threats: "Security alerts",
        keys: "Leaked keys",
        governance: "Account access settings",
    },
}));

const failed = {
    connectionId: "a",
    name: "Prod",
    status: "failed" as const,
    total: 0,
};
const partial = {
    connectionId: "b",
    name: "Staging",
    status: "partial" as const,
    total: 3,
    modules: { posture: "read" as const, governance: "denied" as const },
    coverage: { buckets: { total: 52, read: 41 } },
};

it("shows a failed account as Not checked in danger and a partial one as Partly checked in warning", () => {
    render(<CloudAccountRows accounts={[failed, partial]} />);
    const not = screen.getByText("Not checked");
    const partly = screen.getByText("Partly checked");
    expect(not.className).toContain("text-danger");
    expect(partly.className).toContain("text-warning");
    expect(not.className).not.toEqual(partly.className);
    expect(
        screen.getByText("Nothing was read from this account."),
    ).toBeTruthy();
    expect(
        screen.getByText(
            "Read: Storage settings. Not granted: Account access settings. 41 of 52 buckets read.",
        ),
    ).toBeTruthy();
});

it("names the regions and parts that did not answer, and does not blame the grant", () => {
    const { container } = render(
        <CloudAccountRows
            accounts={[
                {
                    ...partial,
                    modules: { network: "read", access: "read" },
                    coverage: {
                        network: { notRead: ["sa-east-1"] },
                        access: { notRead: ["people"] },
                    },
                },
            ]}
        />,
    );
    const text = container.textContent;
    expect(text).toContain("No full answer from region sa-east-1.");
    expect(text).toContain("No answer for IAM users.");
    expect(text).toContain("Run the scan again");
    expect(text).not.toContain("grant");
});

it("does not call an account Checked when a list was too large to read", () => {
    render(
        <CloudAccountRows
            accounts={[
                {
                    ...partial,
                    status: "read",
                    modules: { posture: "read" },
                    coverage: { network: { notRead: [], capped: true } },
                },
            ]}
        />,
    );
    expect(screen.getByText("Partly checked")).toBeTruthy();
});

it("says a changed address in two sentences, with the checks behind Details", () => {
    const issuer = (host: string) => `https://${host}/api/cloud-identity/c_1`;
    const { container } = render(
        <CloudAccountRows
            accounts={[
                {
                    ...failed,
                    cause: "token-rejected",
                    detail: "other",
                    signedWith: {
                        issuer: issuer("new.example.com"),
                        stackIssuer: issuer("old.example.com"),
                    } as never,
                },
            ]}
        />,
    );
    const details = container.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain("old.example.com");
    details.remove();
    expect(container.textContent).toContain(
        "The address of your Kodus changed, and AWS still trusts the old one.",
    );
    expect(container.textContent).not.toContain("example.com");
});

it("says run the scan again only for a transient cause", () => {
    const { rerender, container } = render(
        <CloudAccountRows accounts={[{ ...failed, cause: "timeout" }]} />,
    );
    expect(container.textContent).toContain("Run the scan again");
    rerender(
        <CloudAccountRows accounts={[{ ...failed, cause: "trust-denied" }]} />,
    );
    expect(container.textContent).not.toContain("Run the scan again");
    expect(screen.getByText("Open the connection")).toBeTruthy();
});

it("renders an old scan without a cause and says it did not record why", () => {
    render(<CloudAccountRows accounts={[failed]} />);
    expect(
        screen.getByText(
            "The scan did not record why. Use Test connection to see why.",
        ),
    ).toBeTruthy();
});

it("names the region and the threat filter the account was read with", () => {
    render(
        <CloudAccountRows
            accounts={[
                {
                    ...partial,
                    modules: { threats: "read" as const },
                    coverage: {
                        region: "us-east-1",
                        threats: {
                            source: "Security Hub" as const,
                            filter: "medium severity and above",
                            capped: true as const,
                        },
                    },
                },
            ]}
        />,
    );
    expect(
        screen.getByText(
            "Read: Security alerts. Security alerts from Security Hub: medium severity and above; there are more alerts than the scan reads. Region: us-east-1.",
        ),
    ).toBeTruthy();
});

it("names the region, the error and whose side a failed sign-in is on", () => {
    const { container } = render(
        <CloudAccountRows
            accounts={[
                {
                    ...failed,
                    cause: "kodus-address",
                    error: "CloudIssuerAddressError",
                    stage: "kodus" as const,
                    coverage: { region: "us-east-1" },
                },
            ]}
        />,
    );
    screen.getByText("Nothing was read from this account. Region: us-east-1.");
    expect(container.textContent).toContain("Error: CloudIssuerAddressError.");
    expect(container.textContent).toContain("Do not deploy the setup again");
    // Our side: the customer cannot fix it, so no link to the connection.
    expect(screen.queryByText("Open the connection")).toBeNull();
});

it("says either side for a ServiceUnavailable stored before the stage was kept", () => {
    const { container } = render(
        <CloudAccountRows
            accounts={[
                {
                    ...failed,
                    cause: "unknown",
                    error: "ServiceUnavailableException",
                },
            ]}
        />,
    );
    expect(container.textContent).toContain(
        "Either Kodus could not create its sign-in token or AWS was unavailable",
    );
    expect(container.textContent).not.toMatch(/AWS refused/);
});

const issuer = "https://app.example/api/proxy/api/cloud-identity/c_1";
const roleArn = "arn:aws:iam::123456789012:role/kodus-x";
const refused = {
    ...failed,
    cause: "token-rejected" as const,
    error: "InvalidIdentityToken",
    stage: "aws" as const,
    enabled: ["posture" as const, "threats" as const],
    signedWith: { issuer, roleArn, region: "us-east-1" },
};

it.each([
    [
        "key-fetch-failed",
        "AWS could not fetch Kodus's signing keys from " + issuer,
    ],
    ["audience-mismatch", "lists a different audience than Kodus signs for"],
    ["other", "Most likely cause: your AWS stack trusts the address Kodus had"],
    [
        "thumbprint-mismatch",
        "does not trust the HTTPS certificate of " + issuer,
    ],
    [undefined, "whose URL is exactly " + issuer],
])(
    "shows what the sign-in used and what to check for detail %s",
    (detail, text) => {
        const { container } = render(
            <CloudAccountRows
                accounts={[
                    { ...refused, detail } as typeof refused & {
                        detail: never;
                    },
                ]}
            />,
        );
        expect(container.textContent).toContain(
            /names|keys|certificate|exactly|trusts the address/.test(text) &&
                detail !== "audience-mismatch"
                ? `Kodus tried to sign in to ${roleArn}.`
                : `Kodus tried to sign in as ${issuer} to ${roleArn}.`,
        );
        expect(container.textContent).toContain(text);
        expect(container.textContent).not.toContain("Test connection shows");
        expect(container.textContent).not.toContain("Kodus signed in");
    },
);

it("keeps 'signed in' when AWS accepted the sign-in and a later read failed", () => {
    const { container } = render(
        <CloudAccountRows
            accounts={[{ ...refused, cause: "timeout" as const }]}
        />,
    );
    expect(container.textContent).toContain(
        `Kodus signed in as ${issuer} to ${roleArn}.`,
    );
    expect(container.textContent).not.toContain("tried to sign in");
});

const stackA =
    "https://old.example/api/proxy/api/cloud-identity/c_" + "a".repeat(32);
const stackB =
    "https://new.example/api/proxy/api/cloud-identity/c_" + "a".repeat(32);
const withStack = (signedWith: object) => ({
    ...refused,
    signedWith: { roleArn, ...signedWith },
});

it("says the address changed, with both values, when the stack issuer differs", () => {
    const { container } = render(
        <CloudAccountRows
            accounts={[withStack({ issuer: stackB, stackIssuer: stackA })]}
        />,
    );
    expect(container.textContent).toContain(
        `The last template Kodus gave was for ${stackA}. Kodus now signs as ${stackB}. Edit the connection, deploy the stack as an update`,
    );
    expect(container.textContent).toContain("IssuerUrl");
});

it("says no change when the addresses are equal, and names only the issuer without a stack issuer", () => {
    const same = render(
        <CloudAccountRows
            accounts={[withStack({ issuer: stackB, stackIssuer: stackB })]}
        />,
    );
    expect(same.container.textContent).toContain(
        "Kodus cannot see which address the stack in AWS trusts",
    );
    expect(same.container.textContent).not.toContain(
        "The last template Kodus gave was for",
    );
    same.unmount();
    const old = render(
        <CloudAccountRows accounts={[withStack({ issuer: stackB })]} />,
    );
    expect(old.container.textContent).toContain(stackB);
    expect(old.container.textContent).not.toContain("Kodus cannot see which");
});

it("warns that an IP-derived address moves with its host", () => {
    const dev = "https://52-67-6-207.sslip.io/api/proxy/api/cloud-identity/c_1";
    const { container } = render(
        <CloudAccountRows accounts={[withStack({ issuer: dev })]} />,
    );
    expect(container.textContent).toContain(
        "This address comes from an IP and changes when the host moves.",
    );
});

it("lists every enabled module as not read when the sign-in failed", () => {
    const { container } = render(<CloudAccountRows accounts={[refused]} />);
    expect(container.textContent).toContain(
        "Not read: Storage settings, Security alerts. The sign-in failed.",
    );
});

it("lists Read, Not granted and Failed, and never says clean for an unread module", () => {
    const { container } = render(
        <CloudAccountRows
            accounts={[
                {
                    connectionId: "c",
                    name: "Dev",
                    status: "partial" as const,
                    total: 0,
                    modules: {
                        posture: "read" as const,
                        threats: "failed" as const,
                        governance: "denied" as const,
                    },
                },
            ]}
        />,
    );
    expect(container.textContent).toContain("Read: Storage settings.");
    expect(container.textContent).toContain(
        "Not granted: Account access settings.",
    );
    expect(container.textContent).toContain(
        "Failed: Security alerts (run the scan again).",
    );
    expect(container.textContent).toContain(
        "No findings in the modules that were read (1 of 3).",
    );
});

it.each([
    [{ threats: { source: "Security Hub" as const, capped: true as const } }],
    [{ threats: { source: "none" as const } }],
    [{ buckets: { total: 52, read: 41 } }],
])(
    "never says Checked of an account that holds more than was read: %j",
    (coverage) => {
        render(
            <CloudAccountRows
                accounts={[
                    {
                        ...partial,
                        status: "read",
                        modules: { threats: "read" },
                        coverage,
                    },
                ]}
            />,
        );
        expect(screen.getByText("Partly checked")).toBeTruthy();
        // Nothing to grant: the connection is not the cause.
        expect(screen.queryByText("Open the connection")).toBeNull();
    },
);

it("says Google Cloud storage was left out of the scan, and how to include it", () => {
    render(
        <CloudAccountRows
            accounts={[
                {
                    connectionId: "g",
                    name: "Google",
                    status: "read",
                    total: 8,
                    enabled: ["posture", "governance"],
                    modules: { governance: "read", posture: "off" },
                },
            ]}
        />,
    );
    expect(
        screen.getByText(
            /Storage settings were left out: include Infrastructure/,
        ),
    ).toBeTruthy();
});
