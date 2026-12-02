/** @jest-environment jsdom */
import { act, render } from "@testing-library/react";

import { RichTextEditor } from "./rich-text-editor";

beforeAll(() => {
    (globalThis as any).ResizeObserver ??= class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
    (document as any).elementFromPoint ??= () => null;
    (Range.prototype as any).getClientRects ??= () => [];
    (Range.prototype as any).getBoundingClientRect ??= () => ({
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
    });
});

const settle = () =>
    act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
    });

// A form with validation on change (the kody rule dialog uses mode "all")
// showed "Instructions are required" on open because mounting the editor
// reported a change nobody made.
describe("RichTextEditor does not report a change it did not get", () => {
    it.each([
        ["empty", ""],
        ["with text", "check {{file.path}}"],
    ])("on mount (%s)", async (_name, value) => {
        const onChange = jest.fn();

        await act(async () => {
            render(
                <RichTextEditor
                    enableMentions
                    saveFormat="text"
                    value={value}
                    onChangeAction={onChange}
                />,
            );
        });
        await settle();

        expect(onChange).not.toHaveBeenCalled();
    });

    it("when disabled toggles", async () => {
        const onChange = jest.fn();
        let rerender!: ReturnType<typeof render>["rerender"];

        await act(async () => {
            ({ rerender } = render(
                <RichTextEditor value="rule" onChangeAction={onChange} />,
            ));
        });
        await act(async () => {
            rerender(
                <RichTextEditor disabled value="rule" onChangeAction={onChange} />,
            );
        });
        await act(async () => {
            rerender(<RichTextEditor value="rule" onChangeAction={onChange} />);
        });
        await settle();

        expect(onChange).not.toHaveBeenCalled();
    });
});
