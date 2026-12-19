/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { fireEvent, render, screen } from "@testing-library/react";

import { ScopeList } from "./scope-list";

jest.mock("@services/parameters/use-code-review-scopes", () => ({
    directoryScopeLabel: (directory: { name: string }) => directory.name,
}));

describe("ScopeList", () => {
    beforeEach(() => {
        jest.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(
            300,
        );
        jest.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(
            350,
        );
    });
    afterEach(() => {
        jest.restoreAllMocks();
    });
    const open = () => {
        const onSelect = jest.fn();
        const repositories = Array.from({ length: 5000 }, (_, i) => ({
            id: String(i),
            name: "tool-" + i,
            isSelected: false,
            directories:
                i === 123
                    ? [
                          {
                              id: "dir99",
                              name: "frontend",
                              paths: ["packages/frontend"],
                          },
                      ]
                    : [],
        }));
        render(
            <ScopeList
                repositories={repositories}
                countFor={() => null}
                isCurrent={() => false}
                onSelect={onSelect}
                isLoading={false}
                isError={false}
            />,
        );
        return { input: screen.getByRole("combobox"), onSelect };
    };
    it("keeps a small DOM and navigates all 5,002 entries with the keyboard", () => {
        const { input, onSelect } = open();
        expect(screen.getAllByRole("option").length).toBeLessThan(30);
        expect(
            screen.getByRole("option", { selected: true }),
        ).toHaveAccessibleName("Global applies to every repository");
        fireEvent.keyDown(input, { key: "End" });
        const last = screen.getByRole("option", { selected: true });
        expect(input).toHaveAttribute("aria-activedescendant", last.id);
        expect(last).toHaveAttribute("aria-posinset", "5002");
        fireEvent.keyDown(input, { key: "Enter" });
        expect(onSelect).toHaveBeenCalledWith({ repositoryId: "4999" });
        fireEvent.keyDown(input, { key: "Home" });
        fireEvent.keyDown(input, { key: "ArrowDown" });
        fireEvent.keyDown(input, { key: "Enter" });
        expect(onSelect).toHaveBeenLastCalledWith({ repositoryId: "0" });
    });
    it("searches directory paths outside the window and prevents empty selections", () => {
        const { input, onSelect } = open();
        fireEvent.change(input, { target: { value: "packages/frontend" } });
        fireEvent.click(screen.getByRole("option", { name: /frontend/ }));
        expect(onSelect).toHaveBeenCalledWith({
            repositoryId: "123",
            directoryId: "dir99",
        });
        fireEvent.change(input, { target: { value: "zzzzz" } });
        expect(screen.getByRole("status").textContent).toBe(
            "No repository matches.",
        );
        fireEvent.keyDown(input, { key: "Enter" });
        expect(onSelect).toHaveBeenCalledTimes(1);
    });
    it("distinguishes identical abbreviations and keeps each target intact", () => {
        const onSelect = jest.fn();
        const repositories = ["alpha", "beta"].map((id) => ({
            id,
            name: "payments-reconciliation-" + id + "-very-long-common-suffix",
            isSelected: false,
            directories: [],
        }));
        render(
            <ScopeList
                repositories={repositories}
                countFor={() => null}
                isCurrent={() => false}
                onSelect={onSelect}
                isLoading={false}
                isError={false}
            />,
        );
        expect(screen.getByText("#1")).toBeInTheDocument();
        fireEvent.click(screen.getByText("#2"));
        expect(onSelect).toHaveBeenCalledWith({ repositoryId: "beta" });
    });
});
