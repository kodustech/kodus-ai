/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";

import { CloudAuthorization, type Setup } from "./cloud-authorization";

const setup: Setup = {
    id: "c_" + "a".repeat(32),
    provider: "aws",
    consoleUrl: "https://console.example",
    region: "us-east-1",
    account: "123456789012",
    template: { Resources: {} },
    terraform: 'resource "aws_iam_role" "kodus" {}',
};
const show = (s: Setup) =>
    render(
        <CloudAuthorization
            setup={s}
            clientId=""
            onClientId={() => undefined}
            onOpen={() => undefined}
            verified={false}
        />,
    );

it("offers a Terraform tab with its copy line and a copy button next to CloudFormation", () => {
    show(setup);
    expect(screen.getByRole("tab", { name: "CloudFormation" })).toBeTruthy();
    const tab = screen.getByRole("tab", { name: "Terraform" });
    fireEvent.mouseDown(tab);
    fireEvent.click(tab);
    expect(
        screen.getByText(
            "Use this if you manage your AWS account with Terraform, so a second stack does not own the same role.",
        ),
    ).toBeTruthy();
    expect(screen.getByText(setup.terraform!)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Copy Terraform/ })).toBeTruthy();
});

it("shows no tabs for a setup without Terraform", () => {
    show({ ...setup, terraform: undefined });
    expect(screen.queryByRole("tab")).toBeNull();
});
