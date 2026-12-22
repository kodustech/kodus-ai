import { coverageNotes, emptyText } from "./cloud-account-check";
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
