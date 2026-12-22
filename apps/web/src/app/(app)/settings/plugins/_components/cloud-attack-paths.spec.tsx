/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react";

import { coverageNotes, emptyText, ReadSummary } from "./cloud-account-check";
import { sourceConfig } from "./cloud-source-fields";

const activity = { regions: ["us-east-1", "sa-east-1"], days: 90 };

it("never calls an account clean because no known attack agent was found", () => {
    const text = emptyText("threat", {
        region: "sa-east-1",
        modules: { activity: "read" },
        activity,
    });
    expect(text).toMatch(/us-east-1 and sa-east-1/);
    expect(text).toMatch(/does not show the account is clean/);
    // With only this module on, Security Hub is not named as read.
    expect(text).not.toMatch(/Security Hub/);
});

it("names the regions whose servers were not read", () => {
    expect(
        coverageNotes({
            instances: { regions: 17, notRead: ["eu-west-1", "me-south-1"] },
        }),
    ).toContain(
        "Servers read in 15 of 17 regions. Not read: eu-west-1, me-south-1.",
    );
});

it("asks for the new modules only when their boxes are ticked", () => {
    const form = new FormData();
    expect(sourceConfig(form).modules).toEqual({ posture: true });
    form.set("instances", "on");
    form.set("activity", "on");
    expect(sourceConfig(form).modules).toEqual({
        posture: true,
        instances: true,
        activity: true,
    });
});

it("shows a read that missed a region as partly checked, on its own row only", () => {
    render(
        <ReadSummary
            connection={{}}
            report={{
                checkedAt: "",
                findings: [],
                modules: { posture: "read", instances: "read" },
                posture: { buckets: 2, checked: 2, truncated: false },
                instances: { regions: 2, notRead: ["eu-west-1"] },
            }}
        />,
    );
    const [storage, servers] = screen
        .getAllByRole("listitem")
        .map((row) => row.textContent);
    expect(storage).toMatch(/Checked2 of 2 buckets/);
    expect(servers).toMatch(/Partly checked.*Not read: eu-west-1/);
});

it("asks for the internet and ways-in reads, and says what each left out", () => {
    const form = new FormData();
    form.set("network", "on");
    form.set("access", "on");
    expect(sourceConfig(form).modules).toEqual({
        posture: true,
        network: true,
        access: true,
    });
    const notes = coverageNotes({
        network: { regions: 17, notRead: ["eu-west-1"] },
        access: { region: "us-east-1", notRead: ["people"] },
    });
    expect(notes).toEqual([
        "Network read in 16 of 17 regions. Not read: eu-west-1.",
        "Not read: users, second factors and keys.",
    ]);
});
