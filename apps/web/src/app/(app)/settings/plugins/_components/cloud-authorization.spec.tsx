/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";

import { CloudAuthorization, type Setup } from "./cloud-authorization";
import { awsDeployCommand } from "./cloud-deploy-command";

const setup: Setup = {
    id: "c_" + "a".repeat(32),
    provider: "aws",
    consoleUrl: "https://console.example",
    region: "us-east-1",
    account: "123456789012",
    template: { Resources: {} },
    terraform: 'resource "aws_iam_role" "kodus" {}',
};
const show = (s: Setup) => {
    const onOpen = jest.fn();
    render(
        <CloudAuthorization
            setup={s}
            clientId=""
            onClientId={() => undefined}
            onOpen={onOpen}
            verified={false}
        />,
    );
    return onOpen;
};

it("asks an AWS administrator for two steps, and keeps the rest behind a line", async () => {
    const writeText = jest.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const onOpen = show({ ...setup, modules: ["posture", "keys"] });
    expect(
        screen.getByText("Kodus will read: storage settings, leaked keys."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Copy command" }));
    await screen.findByText("Copied");
    expect(writeText).toHaveBeenCalledWith(awsDeployCommand(setup));
    expect(onOpen).toHaveBeenCalled();
    expect(
        screen
            .getByRole("link", { name: "Open AWS terminal" })
            .getAttribute("href"),
    ).toContain("cloudshell/home?region=us-east-1");
    const other = screen.getByText("Other ways").closest("details")!;
    expect(other.open).toBe(false);
    expect(other.textContent).toContain("Download template");
    expect(
        screen.getByText("See exactly what it creates").closest("details")!
            .open,
    ).toBe(false);
});

it("has Terraform among the other ways", () => {
    show(setup);
    const tab = screen.getByRole("tab", { name: "Terraform", hidden: true });
    fireEvent.mouseDown(tab);
    fireEvent.click(tab);
    expect(screen.getByText(setup.terraform!)).toBeTruthy();
    expect(screen.getByText("Copy Terraform")).toBeTruthy();
});

it("shows no Terraform tab for a setup without it", () => {
    show({ ...setup, terraform: undefined });
    expect(
        screen.queryByRole("tab", { name: "Terraform", hidden: true }),
    ).toBeNull();
});

it("gives Google Cloud one command, with the ZIP behind a line", () => {
    show({
        ...setup,
        provider: "gcp",
        project: "acme-prod",
        zip: "zip",
        command: "( gcloud )",
    });
    expect(screen.getByRole("button", { name: "Copy command" })).toBeTruthy();
    expect(
        screen
            .getByRole("link", { name: "Open Google Cloud terminal" })
            .getAttribute("href"),
    ).toBe(
        "https://console.cloud.google.com/?cloudshell=true&project=acme-prod",
    );
    const other = screen.getByText("Other ways").closest("details")!;
    expect(other.open).toBe(false);
    expect(other.textContent).toContain("Download Terraform ZIP");
});
