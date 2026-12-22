/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";

import { Checkbox } from "./checkbox";

const icon = () => screen.getByRole("checkbox").querySelector("svg");

describe("Checkbox", () => {
    it("shows its check mark when it starts checked by default", () => {
        render(<Checkbox defaultChecked />);
        expect(icon()).toBeTruthy();
        fireEvent.click(screen.getByRole("checkbox"));
        expect(icon()).toBeNull();
        fireEvent.click(screen.getByRole("checkbox"));
        expect(icon()).toBeTruthy();
    });

    it("shows a check, a dash or nothing for the state it is given", () => {
        const { rerender } = render(<Checkbox checked />);
        expect(icon()?.getAttribute("class")).toContain("check");
        rerender(<Checkbox checked="indeterminate" />);
        expect(icon()?.getAttribute("class")).toContain("minus");
        rerender(<Checkbox checked={false} />);
        expect(icon()).toBeNull();
    });
});
