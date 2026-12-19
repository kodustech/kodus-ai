/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { memo } from "react";
import { fireEvent, render, screen } from "@testing-library/react";

import {
    DataTable,
    DataTableColumnHeader,
    type DataTableColumnDef,
} from "./data-table";

type Row = { name: string };

const rows: Row[] = [{ name: "beta" }, { name: "alpha" }, { name: "gamma" }];

// Jest does not run the React Compiler. `memo` reproduces what it does to the
// header: the `column` prop keeps its identity across sorting changes, so a
// header that only reads `column.getIsSorted()` is never re-rendered.
const CachedHeader = memo(DataTableColumnHeader);

const arrow = (button: HTMLElement) => {
    const svg = button.querySelector("svg");
    if (svg?.classList.contains("lucide-arrow-up")) return "asc";
    if (svg?.classList.contains("lucide-arrow-down")) return "desc";
    if (svg?.classList.contains("lucide-chevrons-up-down")) return "none";
    return svg?.getAttribute("class") ?? "missing";
};

const cellOrder = () =>
    screen
        .getAllByRole("cell")
        .map((cell) => cell.textContent)
        .filter(Boolean);

describe("DataTableColumnHeader", () => {
    it.each([
        ["rendered directly", DataTableColumnHeader],
        ["cached like the React Compiler does", CachedHeader],
    ])("updates the sort arrow on every click when %s", (_label, Header) => {
        const columns: DataTableColumnDef<Row>[] = [
            {
                accessorKey: "name",
                header: ({ column }) => <Header column={column} title="Name" />,
            },
        ];
        render(<DataTable data={rows} columns={columns} />);

        const button = () => screen.getByRole("button", { name: "Name" });
        expect(arrow(button())).toBe("none");
        expect(cellOrder()).toEqual(["beta", "alpha", "gamma"]);

        fireEvent.click(button());
        expect(arrow(button())).toBe("asc");
        expect(cellOrder()).toEqual(["alpha", "beta", "gamma"]);

        fireEvent.click(button());
        expect(arrow(button())).toBe("desc");
        expect(cellOrder()).toEqual(["gamma", "beta", "alpha"]);

        fireEvent.click(button());
        expect(arrow(button())).toBe("none");
        expect(cellOrder()).toEqual(["beta", "alpha", "gamma"]);
    });
});
