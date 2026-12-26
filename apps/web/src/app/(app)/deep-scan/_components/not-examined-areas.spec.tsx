/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react";

import { NotExaminedAreas } from "./not-examined-areas";

const scan = (coverage: object) => ({ coverage }) as any;

describe("NotExaminedAreas", () => {
    it("renders nothing when every area was read to the end", () => {
        const { container } = render(
            <NotExaminedAreas scan={scan({ unitsFailed: 0 })} />,
        );
        expect(container.textContent).toBe("");
    });

    it("names each area and check that did not finish, and counts the rest", () => {
        render(
            <NotExaminedAreas
                scan={scan({
                    notExamined: [
                        {
                            file: "src/orders.ts",
                            classes: ["authz", "injection"],
                            state: "failed",
                        },
                        {
                            file: "src/upload.ts",
                            classes: ["ssrf"],
                            state: "not_reached",
                        },
                    ],
                    notExaminedTotal: 30,
                })}
            />,
        );

        expect(screen.getByText(/Not read to the end · 30 files/)).toBeTruthy();
        expect(screen.getByText("src/orders.ts")).toBeTruthy();
        expect(
            screen.getByText(
                /Not finished: Can someone read or change data, or run actions, they should not \(authorization\)\? Can input run as code or as part of a query \(injection\)\?/,
            ),
        ).toBeTruthy();
        expect(screen.getByText(/not read/)).toBeTruthy();
        expect(screen.getByText("And 28 more.")).toBeTruthy();
    });

    it("says a unit stopped at the limit kept findings", () => {
        render(
            <NotExaminedAreas
                scan={scan({
                    notExamined: [
                        {
                            file: "src/cache.go",
                            classes: ["resource_exhaustion"],
                            state: "not_reached",
                            findings: 1,
                        },
                        {
                            file: "src/two.go",
                            classes: ["ssrf"],
                            state: "not_reached",
                            findings: 2,
                        },
                    ],
                })}
            />,
        );
        expect(
            screen.getByText(/stopped part way; 1 finding kept/),
        ).toBeTruthy();
        expect(
            screen.getByText(/stopped part way; 2 findings kept/),
        ).toBeTruthy();
    });
});
