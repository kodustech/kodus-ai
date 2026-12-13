/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { fireEvent, render, screen } from "@testing-library/react";

import TagInput, { validateTagMaxLength } from "./tag-input";

// Typing appends to whatever the input already holds, which is how a rejected
// value used to leak into the next tag.
const type = (input: HTMLElement, text: string) =>
    fireEvent.change(input, {
        target: { value: (input as HTMLInputElement).value + text },
    });

const enter = (input: HTMLElement) =>
    fireEvent.keyDown(input, { key: "Enter" });

describe("TagInput", () => {
    it("removes a 200-character value by its complete accessible name", () => {
        const tag = "a".repeat(200);
        const onTagsChange = jest.fn();
        render(<TagInput tags={[tag]} onTagsChange={onTagsChange} />);
        fireEvent.click(screen.getByRole("button", { name: `Remove ${tag}` }));
        expect(onTagsChange.mock.calls).toEqual([[[]]]);
    });

    it("removes a tag with a button a keyboard and a screen reader can reach", () => {
        const onTagsChange = jest.fn();
        render(
            <TagInput
                tags={["src/ledger/**", "**/*.test.ts"]}
                onTagsChange={onTagsChange}
            />,
        );

        const remove = screen.getByRole("button", {
            name: "Remove src/ledger/**",
        });
        expect(remove.tagName).toBe("BUTTON");
        fireEvent.click(remove);

        expect(onTagsChange).toHaveBeenCalledWith(["**/*.test.ts"]);
    });

    it("stops adding tags at the configured limit while keeping removal available", () => {
        const onTagsChange = jest.fn();
        render(
            <TagInput
                tags={["ready", "verified"]}
                maxTags={2}
                onTagsChange={onTagsChange}
                placeholder="Add a label"
            />,
        );

        expect(screen.getByPlaceholderText("Add a label")).toBeDisabled();
        fireEvent.click(screen.getByRole("button", { name: "Remove ready" }));
        expect(onTagsChange).toHaveBeenCalledWith(["verified"]);
    });

    it("rejects a tag over the length limit with an inline error and keeps the text to fix", () => {
        const onTagsChange = jest.fn();
        render(<TagInput tags={[]} onTagsChange={onTagsChange} />);

        const input = screen.getByRole("textbox");
        type(input, "a".repeat(150));
        enter(input);

        expect(onTagsChange).not.toHaveBeenCalled();
        expect(screen.getByRole("alert")).toHaveTextContent(
            "100 characters maximum",
        );
        expect(input).toHaveValue("a".repeat(150));
    });

    it("honours a custom length limit", () => {
        const onTagsChange = jest.fn();
        render(
            <TagInput tags={[]} maxLength={5} onTagsChange={onTagsChange} />,
        );

        const input = screen.getByRole("textbox");
        type(input, "abcdef");
        enter(input);
        expect(onTagsChange).not.toHaveBeenCalled();

        fireEvent.change(input, { target: { value: "abcde" } });
        enter(input);
        expect(onTagsChange).toHaveBeenCalledWith(["abcde"]);
    });

    it("clears a rejected duplicate so it does not leak into the next tag", () => {
        const onTagsChange = jest.fn();
        render(<TagInput tags={["wip"]} onTagsChange={onTagsChange} />);

        const input = screen.getByRole("textbox");
        type(input, "wip");
        enter(input);

        expect(onTagsChange).not.toHaveBeenCalled();
        expect(input).toHaveValue("");
        expect(screen.getByRole("alert")).toHaveTextContent(
            '"wip" is already in the list',
        );

        type(input, "draft");
        enter(input);
        expect(onTagsChange).toHaveBeenCalledWith(["wip", "draft"]);
    });

    it("treats a different case as a duplicate when the field is case-insensitive", () => {
        const onTagsChange = jest.fn();
        render(
            <TagInput
                tags={["wip"]}
                caseInsensitive
                onTagsChange={onTagsChange}
            />,
        );

        const input = screen.getByRole("textbox");
        type(input, "WIP");
        enter(input);

        expect(onTagsChange).not.toHaveBeenCalled();
        expect(input).toHaveValue("");
        expect(screen.getByRole("alert")).toHaveTextContent(
            '"WIP" is already in the list',
        );
    });

    it("keeps a different case as a new tag when the field is case-sensitive", () => {
        const onTagsChange = jest.fn();
        render(<TagInput tags={["wip"]} onTagsChange={onTagsChange} />);

        const input = screen.getByRole("textbox");
        type(input, "WIP");
        enter(input);

        expect(onTagsChange).toHaveBeenCalledWith(["wip", "WIP"]);
    });

    it("still ignores a whitespace-only value without an error", () => {
        const onTagsChange = jest.fn();
        render(<TagInput tags={[]} onTagsChange={onTagsChange} />);

        const input = screen.getByRole("textbox");
        type(input, "   ");
        enter(input);

        expect(onTagsChange).not.toHaveBeenCalled();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
});

describe("validateTagMaxLength", () => {
    it("fails a list holding a value over the limit and passes one within it", () => {
        const validate = validateTagMaxLength(100);

        expect(validate(["ok", "a".repeat(101)])).toEqual(
            expect.stringContaining("100 characters maximum"),
        );
        expect(validate(["ok", "a".repeat(100)])).toBe(true);
        expect(validate(undefined)).toBe(true);
    });
});
