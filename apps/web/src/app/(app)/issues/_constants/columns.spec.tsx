/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react";

import { columns } from "./columns";

jest.mock("nuqs", () => ({ useQueryState: () => [null, jest.fn()] }));
jest.mock("@components/ui/markdown", () => ({
    Markdown: ({ children }: { children: React.ReactNode }) => (
        <span data-testid="title">{children}</span>
    ),
}));

const titleCell = (original: object) => {
    const column = columns.find((c) => c.id === "title")!;
    const Cell = column.cell as unknown as (props: {
        row: { original: object };
        getValue: () => string;
    }) => React.ReactElement;
    return render(
        <Cell
            row={{ original }}
            getValue={() => (original as { title: string }).title}
        />,
    );
};

describe("issues table title of a deep scan finding", () => {
    const base = {
        uuid: "u1",
        title: "Raw SQL in search",
        source: "security_scan",
        filePath: "src/search.ts",
        startLine: 5,
        vulnerabilityClass: "injection",
    };

    it("shows only the open question of a finding with no evidence", () => {
        titleCell({ ...base, evidence: { verified: false } });
        expect(screen.getByTestId("title").textContent).toBe(
            "Open question: at src/search.ts:5, can input run as code or as part of a query (injection)? The independent check could not judge it.",
        );
        expect(screen.getByText("Open question")).toBeTruthy();
        expect(document.body.textContent).not.toContain("Raw SQL");
    });

    it("keeps the title of a proven finding and of a code review issue", () => {
        const { unmount } = titleCell({
            ...base,
            evidence: { verified: true },
        });
        expect(screen.getByTestId("title").textContent).toBe(
            "Raw SQL in search",
        );
        expect(screen.getByText("Proven")).toBeTruthy();
        unmount();
        titleCell({ uuid: "u2", title: "Unhandled promise" });
        expect(screen.getByTestId("title").textContent).toBe(
            "Unhandled promise",
        );
        expect(screen.queryByText("Open question")).toBeNull();
    });
});
