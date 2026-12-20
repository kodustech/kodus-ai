/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react";

import { CloudAccountRows } from "./cloud-account-rows";

jest.mock("../../settings/plugins/_components/cloud-account-check", () => ({
    moduleNames: {
        posture: "Posture",
        threats: "Threats",
        keys: "Leaked keys",
        governance: "Account governance",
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

it("shows a failed account as Not read in danger and a partial one as Partly read in warning", () => {
    render(<CloudAccountRows accounts={[failed, partial]} />);
    const not = screen.getByText("Not read");
    const partly = screen.getByText("Partly read");
    expect(not.className).toContain("text-danger");
    expect(partly.className).toContain("text-warning");
    expect(not.className).not.toEqual(partly.className);
    expect(
        screen.getByText("Nothing was read from this account."),
    ).toBeTruthy();
    expect(
        screen.getByText(
            "Read: Posture. Not readable: Account governance (access denied). 41 of 52 buckets read.",
        ),
    ).toBeTruthy();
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
            "Read: Threats. Threats from Security Hub: medium severity and above, page limit reached. Region: us-east-1.",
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
    expect(container.textContent).toContain("(CloudIssuerAddressError)");
    expect(container.textContent).toContain("Do not redeploy the stack");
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
