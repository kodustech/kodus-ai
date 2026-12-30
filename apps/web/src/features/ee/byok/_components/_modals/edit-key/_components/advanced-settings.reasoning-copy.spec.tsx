/** @jest-environment jsdom */
/**
 * The reasoning copy the BYOK form shows for each kind of capability answer
 * the production sweep found.
 *
 * The capability objects are not invented here: `CAPABILITY_KINDS` holds the
 * API's answer for a real production (provider, model), and
 * `get-model-capabilities.prod-shapes.spec.ts` fails when the use case stops
 * answering exactly that. So the form is checked against the shape it really
 * receives, and a provider change that moves a model to another kind fails
 * there by name instead of silently testing a different branch here.
 */
import "@testing-library/jest-dom";

import {
    CAPABILITY_KINDS,
    type CapabilityKind,
} from "@libs/organization/application/use-cases/organizationParameters/get-model-capabilities.kinds.fixture";
import { fireEvent, render, screen } from "@testing-library/react";
import { FormProvider, useForm } from "react-hook-form";

import { ByokAdvancedSettings } from "./advanced-settings";

const ALWAYS_ON_COPY = /This model always reasons\. Its level can.t be set/;
const UNSUPPORTED_COPY = /This model doesn.t support reasoning/;
const APP_DEFAULT_COPY = /runs at the default level the app picks/;
const MODEL_OWN_DEFAULT_COPY = /model.s own default/;

const mockCaps: { current: Record<string, unknown> | undefined } = {
    current: undefined,
};
jest.mock("@services/organizationParameters/hooks", () => ({
    useModelCapabilities: () => ({ data: mockCaps.current }),
}));

function Harness({
    provider,
    model,
    reasoningEffort = null,
}: {
    provider: string;
    model: string;
    reasoningEffort?: string | null;
}) {
    const form = useForm({
        defaultValues: {
            provider,
            model,
            reasoningEffort,
            reasoningConfigOverride: null,
        } as any,
    });
    return (
        <FormProvider {...form}>
            <ByokAdvancedSettings />
        </FormProvider>
    );
}

function renderKind(
    { provider, model, caps }: CapabilityKind,
    reasoningEffort: string | null = null,
) {
    // The response travels as JSON, so the form sees what survives it.
    mockCaps.current = JSON.parse(JSON.stringify(caps));
    render(
        <Harness
            provider={provider}
            model={model}
            reasoningEffort={reasoningEffort}
        />,
    );
    const advanced = screen.queryByText("Advanced settings");
    if (advanced) fireEvent.click(advanced);
}

const toggle = (label: string) =>
    screen.getByText(label, { selector: "button" });

describe("ByokAdvancedSettings — reasoning copy per production capability kind", () => {
    describe("always reasons, no level to send (openai_compatible MiniMax-M3.1-Flash)", () => {
        const kind = CAPABILITY_KINDS.alwaysOn;

        it("says it always reasons, not that it has no reasoning", () => {
            renderKind(kind);
            expect(screen.getByText(ALWAYS_ON_COPY)).toBeInTheDocument();
            expect(
                screen.getByText(MODEL_OWN_DEFAULT_COPY),
            ).toBeInTheDocument();
            expect(
                screen.queryByText(APP_DEFAULT_COPY),
            ).not.toBeInTheDocument();
            expect(
                screen.queryByText(UNSUPPORTED_COPY),
            ).not.toBeInTheDocument();
        });

        // Whatever the slot saved, no level control is shown: an Off selected
        // over "always reasons" contradicted the copy (#2036).
        it.each([null, "none", "high"])(
            "shows no level to pick, with %p saved",
            (saved) => {
                renderKind(kind, saved);
                for (const level of [
                    "Off",
                    "Low",
                    "Medium",
                    "High",
                    "Custom",
                ]) {
                    expect(
                        screen.queryByText(level, { selector: "button" }),
                    ).not.toBeInTheDocument();
                }
                expect(screen.queryByRole("radio")).not.toBeInTheDocument();
            },
        );
    });

    // #2036 QA: on the Anthropic endpoint M3.1 takes adaptive thinking with
    // an effort, but the form offered no level, and Off would mean nothing.
    describe("always reasons, with levels (anthropic_compatible MiniMax-M3.1-Flash)", () => {
        const kind = CAPABILITY_KINDS.alwaysOnWithLevels;
        const LEVELS_COPY = /always reasons, so it can.t be turned off/;

        it("offers its levels and not Off", () => {
            renderKind(kind);
            for (const level of ["Low", "Medium", "High"]) {
                expect(toggle(level)).toBeEnabled();
            }
            expect(toggle("Off")).toBeDisabled();
            expect(screen.getByText(LEVELS_COPY)).toBeInTheDocument();
            // MiniMax M3.1 on the Anthropic wire keeps its own default: no
            // level is sent when the slot has none saved (#2036).
            expect(
                screen.getByText(MODEL_OWN_DEFAULT_COPY),
            ).toBeInTheDocument();
            expect(
                screen.queryByText(APP_DEFAULT_COPY),
            ).not.toBeInTheDocument();
            expect(screen.queryByText(ALWAYS_ON_COPY)).not.toBeInTheDocument();
            expect(
                screen.queryByText(UNSUPPORTED_COPY),
            ).not.toBeInTheDocument();
        });

        it("shows nothing picked when no level is saved, not Off", () => {
            renderKind(kind);
            expect(toggle("Off")).toHaveAttribute("data-state", "off");
            for (const level of ["Low", "Medium", "High"]) {
                expect(toggle(level)).toHaveAttribute("data-state", "off");
            }
        });

        it("keeps a saved level", () => {
            renderKind(kind, "high");
            expect(toggle("High")).toHaveAttribute("data-state", "on");
        });

        it("clears a saved Off, which this model cannot do", () => {
            renderKind(kind, "none");
            expect(toggle("Off")).toHaveAttribute("data-state", "off");
        });

        // #2795 review: Off is locked, so clicking the picked level again was
        // the only way back to the model's default, and it did nothing.
        it("goes back to no level when the picked one is clicked again", () => {
            renderKind(kind, "low");
            fireEvent.click(toggle("Low"));
            for (const level of ["Off", "Low", "Medium", "High"]) {
                expect(toggle(level)).toHaveAttribute("data-state", "off");
            }
        });

        // #2795 review: clicking Custom again unpicked it too, so its JSON
        // box went away and the next save deleted the override.
        it("keeps Custom and its override box when Custom is clicked again", () => {
            renderKind(kind, "custom");
            expect(screen.getByRole("textbox")).toBeInTheDocument();
            fireEvent.click(toggle("Custom"));
            expect(toggle("Custom")).toHaveAttribute("data-state", "on");
            expect(screen.getByRole("textbox")).toBeInTheDocument();
        });
    });

    describe("no reasoning (openai gpt-4o-mini)", () => {
        const kind = CAPABILITY_KINDS.unsupported;

        it("says it doesn't support reasoning", () => {
            renderKind(kind);
            expect(screen.getByText(UNSUPPORTED_COPY)).toBeInTheDocument();
            expect(screen.queryByText(ALWAYS_ON_COPY)).not.toBeInTheDocument();
        });

        it("locks every level but Off", () => {
            renderKind(kind);
            expect(toggle("Off")).toBeEnabled();
            for (const level of ["Low", "Medium", "High", "Custom"]) {
                expect(toggle(level)).toBeDisabled();
            }
        });
    });

    describe("reasons at some levels (openai gpt-5.4)", () => {
        const kind = CAPABILITY_KINDS.supportedWithLevels;

        it("shows neither the always-on nor the unsupported copy", () => {
            renderKind(kind);
            expect(screen.queryByText(ALWAYS_ON_COPY)).not.toBeInTheDocument();
            expect(
                screen.queryByText(UNSUPPORTED_COPY),
            ).not.toBeInTheDocument();
        });

        it("offers exactly the levels the API listed", () => {
            renderKind(kind);
            expect(toggle("Low")).toBeDisabled();
            for (const level of ["Off", "Medium", "High", "Custom"]) {
                expect(toggle(level)).toBeEnabled();
            }
        });

        // Off is how this model returns to no reasoning, so a picked level
        // stays picked when clicked again.
        it("keeps the picked level when it is clicked again", () => {
            renderKind(kind, "high");
            fireEvent.click(toggle("High"));
            expect(toggle("High")).toHaveAttribute("data-state", "on");
        });
    });

    describe("a Kimi brand model that always thinks (moonshot kimi-k3.1-pro)", () => {
        // The brand exposes reasoning, so the form must not say the model has
        // no reasoning or that its level cannot be set. It still cannot turn
        // thinking off, so Off is locked and the copy says so.
        const kind = CAPABILITY_KINDS.brandAlwaysThinking;

        it("locks Off, keeps the levels open, and says why", () => {
            renderKind(kind);
            expect(screen.queryByText(ALWAYS_ON_COPY)).not.toBeInTheDocument();
            expect(
                screen.queryByText(UNSUPPORTED_COPY),
            ).not.toBeInTheDocument();
            expect(
                screen.getByText(/always reasons, so it can.t be turned off/),
            ).toBeInTheDocument();
            // This brand is sent the app's default level when none is saved.
            expect(screen.getByText(APP_DEFAULT_COPY)).toBeInTheDocument();
            expect(
                screen.queryByText(MODEL_OWN_DEFAULT_COPY),
            ).not.toBeInTheDocument();
            expect(toggle("Off")).toBeDisabled();
            for (const level of ["Low", "Medium", "High", "Custom"]) {
                expect(toggle(level)).toBeEnabled();
            }
        });
    });
});
