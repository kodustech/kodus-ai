/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react";

import { SecuritySetup } from "./security-setup";

jest.mock("./schedules-dialog", () => ({ SchedulesButton: () => null }));
jest.mock("./threat-model", () => ({ ThreatModel: () => <p>Threat model</p> }));

it("shows a repository's settings only when the cloud accounts are not picked", () => {
    const view = render(<SecuritySetup repositories={[]} onPick={jest.fn()} />);
    expect(screen.getByText("Linked repositories")).toBeTruthy();
    expect(screen.getByText("Threat model")).toBeTruthy();
    view.rerender(<SecuritySetup cloud repositories={[]} onPick={jest.fn()} />);
    expect(screen.getByText("Cloud accounts")).toBeTruthy();
    expect(screen.queryByText("Linked repositories")).toBeNull();
    expect(screen.queryByText("Threat model")).toBeNull();
});
