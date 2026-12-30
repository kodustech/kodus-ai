/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { fireEvent, render, screen } from "@testing-library/react";
import { FormProvider, useForm } from "react-hook-form";

import { ByokAdvancedSettings } from "./advanced-settings";

// The model reports it CAN reason (a thinking model like Kimi) so the toggle is
// enabled — this is exactly the case the "Off doesn't persist" bug lived in.
const mockCaps: { current: Record<string, unknown> } = {
    current: {
        supportsReasoning: true,
        temperature: { kind: "adjustable" },
        reasoningOptions: [],
    },
};
jest.mock("@services/organizationParameters/hooks", () => ({
    useModelCapabilities: () => ({ data: mockCaps.current }),
}));

function Harness({
    onValues,
    reasoningEffort = "medium",
}: {
    onValues: (v: any) => void;
    reasoningEffort?: string | null;
}) {
    const form = useForm({
        defaultValues: {
            provider: "moonshot",
            model: "kimi-k2.6",
            // Starts at 'medium' — the catalog default the bug fell back to.
            reasoningEffort,
            reasoningConfigOverride: null,
        } as any,
    });
    onValues(() => form.getValues());
    return (
        <FormProvider {...form}>
            <ByokAdvancedSettings />
        </FormProvider>
    );
}

describe("ByokAdvancedSettings — reasoning toggle persistence (regression)", () => {
    it("selecting Off stores the explicit 'none' effort, NOT null (so it survives the save round-trip)", () => {
        let getValues: () => any = () => ({});
        render(<Harness onValues={(g) => (getValues = g)} />);

        // Sanity: starts at the catalog default.
        expect(getValues().reasoningEffort).toBe("medium");

        // Expand the collapsed "Advanced settings" section, then click "Off".
        const advanced = screen.queryByText("Advanced settings");
        if (advanced) fireEvent.click(advanced);
        fireEvent.click(screen.getByText("Off"));

        // The bug mapped Off → null, which buildConfig then dropped → the read
        // fell back to the catalog default (medium). It MUST be the explicit
        // 'none' so it persists and actually turns thinking off.
        expect(getValues().reasoningEffort).toBe("none");
        expect(getValues().reasoningEffort).not.toBeNull();
    });
});

describe("ByokAdvancedSettings — a model that refuses Off", () => {
    const caps = {
        temperature: { kind: "unsupported" },
        supportsReasoning: true,
        reasoningOptions: ["low", "medium", "high"],
        reasoningOffUnavailable: true,
    };

    it("disables Off, clears a stored Off, and says why", () => {
        mockCaps.current = caps;
        let getValues: () => any = () => ({});
        render(
            <Harness
                reasoningEffort="none"
                onValues={(g) => (getValues = g)}
            />,
        );
        fireEvent.click(screen.getByText("Advanced settings"));

        const off = screen.getByText("Off", { selector: "button" });
        expect(off).toBeDisabled();
        expect(off).toHaveAttribute("data-state", "off");
        expect(getValues().reasoningEffort).toBeNull();
        expect(
            screen.getByText(/always reasons, so it can.t be turned off/),
        ).toBeInTheDocument();
    });

    it("shows nothing picked when no level is stored, not Off", () => {
        mockCaps.current = caps;
        render(<Harness reasoningEffort={null} onValues={() => undefined} />);
        fireEvent.click(screen.getByText("Advanced settings"));

        expect(screen.getByText("Off", { selector: "button" })).toHaveAttribute(
            "data-state",
            "off",
        );
        for (const level of ["Low", "Medium", "High"]) {
            expect(
                screen.getByText(level, { selector: "button" }),
            ).toHaveAttribute("data-state", "off");
        }
    });
});

describe("ByokAdvancedSettings — a model with no reasoning level to set (#2036)", () => {
    const withCaps = (caps: Record<string, unknown>) => {
        mockCaps.current = {
            temperature: { kind: "adjustable" },
            reasoningOptions: [],
            ...caps,
        };
        render(<Harness onValues={() => undefined} />);
        const advanced = screen.queryByText("Advanced settings");
        if (advanced) fireEvent.click(advanced);
    };

    it("says a model that always reasons does reason, not that it has none", () => {
        withCaps({ supportsReasoning: false, reasoningAlwaysOn: true });
        expect(screen.getByText(/always reasons/i)).toBeInTheDocument();
        expect(
            screen.queryByText(/doesn.t support reasoning/i),
        ).not.toBeInTheDocument();
    });

    it("still says a model without reasoning has none", () => {
        withCaps({ supportsReasoning: false });
        expect(
            screen.getByText(/doesn.t support reasoning/i),
        ).toBeInTheDocument();
    });
});
