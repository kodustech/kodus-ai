/** @jest-environment jsdom */
import { toast } from "@components/ui/toaster/use-toast";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { CopyFixPromptButton } from "./copy-fix-prompt-button";

jest.mock("@services/issues/fetch", () => ({ getIssuesFixPrompt: jest.fn() }));
jest.mock("src/app/(app)/settings/_components/context", () => ({
    useFeatureFlags: () => ({ deepScan: true }),
}));
jest.mock("@components/ui/toaster/use-toast", () => ({ toast: jest.fn() }));
jest.mock("@components/ui/button", () => ({
    Button: ({ children, onClick }: React.ComponentProps<"button">) => (
        <button onClick={onClick}>{children}</button>
    ),
}));

const prompt = { included: ["1"], skipped: [], prompt: "Fix one issue" };
const originalClipboard = Object.getOwnPropertyDescriptor(
    navigator,
    "clipboard",
);
const originalItem = Object.getOwnPropertyDescriptor(
    globalThis,
    "ClipboardItem",
);

afterEach(() => {
    for (const [target, name, descriptor] of [
        [navigator, "clipboard", originalClipboard],
        [globalThis, "ClipboardItem", originalItem],
    ] as const) {
        if (descriptor) Object.defineProperty(target, name, descriptor);
        else Reflect.deleteProperty(target, name);
    }
    jest.clearAllMocks();
});

it("performs one fallback write and reports success only after it finishes", async () => {
    let finish!: () => void;
    const writeText = jest.fn(
        () =>
            new Promise<void>((resolve) => {
                finish = resolve;
            }),
    );
    Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
    });
    render(<CopyFixPromptButton ids={["1"]} getPrompt={async () => prompt} />);
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText).toHaveBeenCalledWith(prompt.prompt);
    expect(toast).not.toHaveBeenCalled();
    finish();
    await screen.findByText("Copied");
});

it("handles an early clipboard denial followed by a failed batch", async () => {
    let fail!: (reason: Error) => void;
    const getPrompt = () =>
        new Promise<typeof prompt>((_resolve, reject) => {
            fail = reject;
        });
    Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
            write: jest.fn().mockRejectedValue(new Error("denied")),
        },
    });
    Object.defineProperty(globalThis, "ClipboardItem", {
        configurable: true,
        value: class {},
    });
    render(<CopyFixPromptButton ids={["1"]} getPrompt={getPrompt} />);
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() =>
        expect(toast).toHaveBeenCalledWith(
            expect.objectContaining({ variant: "danger" }),
        ),
    );
    fail(new Error("batch unavailable"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(toast).toHaveBeenCalledTimes(1);
});
