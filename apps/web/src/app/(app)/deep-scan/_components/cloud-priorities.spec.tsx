/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";

import { anchor } from "../../settings/plugins/_components/cloud-account-check";
import { CloudPriorities } from "./cloud-priorities";

const priority = {
    title: "Public uploads bucket",
    why: "src/upload.ts stores customer documents in it.",
    impact: "Anyone with the link can read them.",
    fix: "Turn on Block Public Access in s3.tf.",
    findings: [
        {
            account: "Prod",
            severity: "critical" as const,
            kind: "exposure",
            title: "Bucket is public",
            resource: "uploads",
            source: "S3",
        },
    ],
};

it("ranks what to act on first and opens the issue it covers", () => {
    const target = document.createElement("li");
    target.id = anchor("exposure:Bucket is public");
    target.scrollIntoView = jest.fn();
    document.body.appendChild(target);
    render(<CloudPriorities priorities={[priority]} codeRead />);
    expect(screen.getByText("1. Public uploads bucket")).toBeTruthy();
    expect(screen.getByText(/stores customer documents/)).toBeTruthy();
    expect(screen.getByText("Prod · uploads")).toBeTruthy();
    expect(screen.queryByText(/did not read the repository/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show issue" }));
    expect(target.scrollIntoView).toHaveBeenCalled();
});

it("says when the ranking could not know what the code uses, and shows nothing without priorities", () => {
    const { container, rerender } = render(
        <CloudPriorities priorities={[]} codeRead={false} />,
    );
    expect(container.textContent).toBe("");
    rerender(<CloudPriorities priorities={[priority]} codeRead={false} />);
    expect(screen.getByText(/did not read the repository/)).toBeTruthy();
});

it("says how old the read the ranking came from is", () => {
    const { rerender } = render(
        <CloudPriorities
            priorities={[priority]}
            codeRead
            readAt={new Date(Date.now() - 3 * 86_400_000).toISOString()}
        />,
    );
    expect(
        screen.getByText(/Ranked from what the scan read 3 days ago/),
    ).toBeTruthy();
    rerender(<CloudPriorities priorities={[priority]} codeRead readAt="bad" />);
    expect(screen.queryByText(/Ranked from/)).toBeNull();
});
