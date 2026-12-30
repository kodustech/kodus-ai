/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { SecuritySetup } from "./security-setup";

jest.mock("./schedules-dialog", () => ({ SchedulesButton: () => null }));
jest.mock("./threat-model", () => ({ ThreatModel: () => <p>Threat model</p> }));

const mockSave = jest.fn();
let mockSaved: { check: boolean; alerts: boolean };
jest.mock("@services/security-scans/package-check", () => ({
    usePackageCheck: (_team: string, repositoryId?: string) => ({
        saved: repositoryId ? mockSaved : undefined,
        isError: false,
        save: mockSave,
    }),
}));
let mockConnections: object[] | undefined;
jest.mock("@services/security-scans/cloud", () => ({
    providers: { aws: "AWS" },
    useCloudConnections: (team?: string) => ({
        data: team ? mockConnections : undefined,
    }),
}));
let mockManage = true;
jest.mock("@services/permissions/hooks", () => ({
    usePermission: () => mockManage,
}));
jest.mock("src/core/providers/selected-team-context", () => ({
    useSelectedTeamId: () => ({ teamId: "t" }),
}));

const setup = () =>
    render(
        <SecuritySetup
            repository={{ id: "r", fullName: "o/r" }}
            repositories={[]}
            onPick={jest.fn()}
        />,
    );
beforeEach(() => {
    mockManage = true;
    mockConnections = undefined;
    mockSaved = { check: false, alerts: false };
    mockSave.mockReset().mockResolvedValue({});
});

it("turns the vulnerability alerts of the picked repository on, saying what leaves", async () => {
    setup();
    screen.getByText(/private npm names included, to OSV.dev/);
    fireEvent.click(screen.getByRole("switch"));
    await waitFor(() =>
        expect(mockSave).toHaveBeenCalledWith({ alerts: true }),
    );
});

it("with the alerts off, says that scans still send the names when they do", () => {
    mockSaved = { check: true, alerts: false };
    setup();
    screen.getByText(/still check its packages on OSV.dev/);
});

it("says a failed save, and shows only the state to who cannot change it", async () => {
    mockSave.mockRejectedValue(new Error());
    const view = setup();
    fireEvent.click(screen.getByRole("switch"));
    await screen.findByText(/couldn’t save this/);
    view.unmount();
    mockManage = false;
    setup();
    expect(screen.queryByRole("switch")).toBeNull();
    screen.getByText("Off");
});

it("shows a repository's settings only when the cloud accounts are not picked", () => {
    const view = render(<SecuritySetup repositories={[]} onPick={jest.fn()} />);
    expect(screen.getByText("Linked repositories")).toBeTruthy();
    expect(screen.getByText("Threat model")).toBeTruthy();
    screen.getByText(/Pick a repository above to be told/);
    view.rerender(<SecuritySetup cloud repositories={[]} onPick={jest.fn()} />);
    expect(screen.getByText("Cloud accounts")).toBeTruthy();
    expect(screen.queryByText("Linked repositories")).toBeNull();
    expect(screen.queryByText("Threat model")).toBeNull();
    expect(screen.queryByText("Vulnerability alerts")).toBeNull();
});

it("says which cloud accounts are connected, and offers to connect when none is", () => {
    const aws = { name: "prod", provider: "aws" };
    const row = () => screen.getByText(/\(AWS\)/).textContent;
    const at = (connections: object[]) => {
        mockConnections = connections;
        return setup();
    };
    let view = at([
        { ...aws, verified: true },
        { ...aws, name: "half" },
    ]);
    expect(row()).toMatch(/^prod \(AWS\) connected\./);
    view.unmount();
    view = at([{ ...aws, verified: true, signInFailedAt: "2026-01-01" }]);
    expect(row()).toBe("prod (AWS) not read: the sign-in is failing.");
    view.unmount();
    view = at([aws]);
    screen.getByText("A connection is waiting to be finished.");
    view.unmount();
    at([]);
    screen.getByText(/None connected yet/);
    screen.getByRole("link", { name: "Connect a cloud account" });
});

it("does not say none is connected to who may not see the accounts", () => {
    mockManage = false;
    mockConnections = [];
    setup();
    expect(screen.queryByText(/None connected yet/)).toBeNull();
});
