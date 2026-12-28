/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { TooltipProvider } from "@components/ui/tooltip";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { FormProvider, useForm, type UseFormReturn } from "react-hook-form";

import { BaseBranches } from "./base-branches";
import { IgnoredTitleKeywords } from "./ignored-title-keywords";

beforeAll(() => {
    (globalThis as any).ResizeObserver ??= class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
});

jest.mock("next/navigation", () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
    usePathname: () => "/settings/code-review/global/general",
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ repositoryId: "global" }),
}));

jest.mock("src/app/(app)/settings/code-review/_components/override", () => ({
    OverrideIndicatorForm: () => null,
}));

const LONG = "a".repeat(150);

const setup = (values: { keywords?: string[]; branches?: string[] }) => {
    let form!: UseFormReturn<any>;
    const Harness = () => {
        form = useForm({
            defaultValues: {
                ignoredTitleKeywords: { value: values.keywords ?? [] },
                baseBranches: { value: values.branches ?? [] },
            },
        });
        return (
            <TooltipProvider>
                <FormProvider {...form}>
                    <IgnoredTitleKeywords />
                    <BaseBranches />
                </FormProvider>
            </TooltipProvider>
        );
    };
    render(<Harness />);
    return { getForm: () => form };
};

const keywordInput = () =>
    screen.getByPlaceholderText("Press Enter to add a title");

describe("Ignore title keywords", () => {
    it("rejects a keyword over 100 characters before adding it", () => {
        const { getForm } = setup({ keywords: [] });

        fireEvent.change(keywordInput(), { target: { value: LONG } });
        fireEvent.keyDown(keywordInput(), { key: "Enter" });

        expect(getForm().getValues("ignoredTitleKeywords.value")).toEqual([]);
        expect(screen.getByRole("alert")).toHaveTextContent(
            "100 characters maximum",
        );
    });

    it("matches duplicates case-insensitively, as the review does", () => {
        const { getForm } = setup({ keywords: ["wip"] });

        fireEvent.change(keywordInput(), { target: { value: "WIP" } });
        fireEvent.keyDown(keywordInput(), { key: "Enter" });

        expect(getForm().getValues("ignoredTitleKeywords.value")).toEqual([
            "wip",
        ]);
        expect(keywordInput()).toHaveValue("");
    });

    it("blocks the save when a stored keyword is over the limit", async () => {
        const { getForm } = setup({ keywords: ["wip", LONG] });

        let valid = true;
        await act(async () => {
            valid = await getForm().trigger("ignoredTitleKeywords.value");
        });

        expect(valid).toBe(false);
    });
});

describe("Base branches", () => {
    it("blocks the save when a stored branch is over the limit", async () => {
        const { getForm } = setup({ branches: ["main", LONG] });

        let valid = true;
        await act(async () => {
            valid = await getForm().trigger("baseBranches.value");
        });

        expect(valid).toBe(false);
    });
});

describe("a value stored over the limit", () => {
    // The layout validates on mount, which marks the form invalid without a
    // field error, and Save stays disabled, so the message must come from the
    // stored value or the user never learns what blocks the save.
    it("explains the keyword on load, before any submit", () => {
        setup({ keywords: ["wip", LONG] });

        expect(screen.getByText(/is too long/)).toBeInTheDocument();
    });

    it("explains the branch on load, before any submit", () => {
        setup({ branches: ["main", LONG] });

        expect(screen.getByText(/is too long/)).toBeInTheDocument();
    });

    it("clears the message once the long keyword is removed", () => {
        const { getForm } = setup({ keywords: ["wip", LONG] });

        act(() => {
            getForm().setValue("ignoredTitleKeywords.value", ["wip"]);
        });

        expect(screen.queryByText(/is too long/)).not.toBeInTheDocument();
    });
});
