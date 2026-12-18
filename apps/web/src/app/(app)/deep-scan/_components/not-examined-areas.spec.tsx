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

        expect(screen.getByText(/Not read to the end · 30 areas/)).toBeTruthy();
        expect(screen.getByText("src/orders.ts")).toBeTruthy();
        expect(screen.getByText(/Authorization, Injection/)).toBeTruthy();
        expect(screen.getByText(/not reached before the limit/)).toBeTruthy();
        expect(screen.getByText("And 28 more.")).toBeTruthy();
    });
});
