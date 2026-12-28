/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";
import { ClipboardHelpers } from "src/core/utils/clipboard";

import { AttackChains, chainPrompt } from "./attack-chains";

const chain = {
    title: "Anyone reads customer uploads",
    story: "The upload route needs no login and writes to a public bucket.",
    impact: "Every customer file is readable.",
    breakingFix: "Require a session on the upload route.",
    fixFile: "src/upload.ts",
    severity: "critical" as const,
    rationale: "src/upload.ts:10 has no guard; it puts to uploads-prod.",
    evidence: [
        {
            id: "F0",
            kind: "code" as const,
            label: "high · Upload route needs no login",
            place: "src/upload.ts:10",
        },
        {
            id: "C0",
            kind: "cloud" as const,
            label: "critical · Bucket is public · uploads-prod",
            account: "Prod",
        },
    ],
};

describe("AttackChains", () => {
    it("shows each confirmed chain with what it links and the fix that breaks it", () => {
        render(<AttackChains chains={[chain]} />);
        expect(
            screen.getByText("1. Anyone reads customer uploads"),
        ).toBeTruthy();
        expect(
            screen.getByText("critical · Bucket is public · uploads-prod"),
        ).toBeTruthy();
        expect(
            screen.getByText("Require a session on the upload route."),
        ).toBeTruthy();
    });

    it("copies a prompt for the coding agent that names the fix and the confirmed links", () => {
        const spy = jest
            .spyOn(ClipboardHelpers, "copyTextToClipboard")
            .mockResolvedValue(undefined as never);
        render(<AttackChains chains={[chain]} />);
        fireEvent.click(screen.getByRole("button", { name: /copy prompt/i }));
        expect(spy).toHaveBeenCalledWith(chainPrompt(chain));
        expect(chainPrompt(chain)).toContain("src/upload.ts");
        expect(chainPrompt(chain)).toContain("revoked at the provider");
    });

    it("says nobody looked for combinations, instead of showing nothing", () => {
        const { rerender } = render(
            <AttackChains chains={[]} skipped="budget" />,
        );
        screen.getByText(/stopped at its spending limit before looking/);
        rerender(<AttackChains chains={[]} skipped="failed" />);
        screen.getByText(/something failed while looking/);
    });

    it("names what could not be checked, never as confirmed", () => {
        render(
            <AttackChains chains={[]} unchecked={["Leaked key opens S3"]} />,
        );
        screen.getByText("Leaked key opens S3");
        screen.getByText(/Not checked: Kodus suspected this combination/);
        expect(screen.queryByText(/checked link by link/)).toBeNull();
    });

    it("renders nothing without chains", () => {
        const { container } = render(<AttackChains chains={[]} />);
        expect(container.innerHTML).toBe("");
    });
});
