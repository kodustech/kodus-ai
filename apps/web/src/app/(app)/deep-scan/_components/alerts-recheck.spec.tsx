/** @jest-environment jsdom */
import {
    configureAdvisories,
    getSecurityScan,
} from "@services/security-scans/fetch";
import type { SecurityScan } from "@services/security-scans/types";
import { fireEvent, screen, waitFor } from "@testing-library/react";

import { advisoriesUnchecked, AlertsRecheck } from "./alerts-recheck";
import { renderWithQuery as render } from "./testing/render-with-query";

let mockManage = true;
jest.mock("@services/permissions/hooks", () => ({
    usePermission: () => mockManage,
}));
jest.mock("@services/security-scans/fetch", () => ({
    configureAdvisories: jest.fn(),
    getSecurityScan: jest.fn(),
}));

const scan = {
    uuid: "scan",
    status: "completed",
    repository: { id: "123" },
} as SecurityScan;
const report = (over: Record<string, unknown> = {}, checked?: boolean) =>
    ({
        catalog: false,
        partial: true,
        buckets: [],
        sources: [
            {
                packages: [{ name: "a" }],
                ...(checked === undefined
                    ? {}
                    : { advisoriesChecked: checked }),
            },
        ],
        ...over,
    }) as any;

beforeEach(() => {
    mockManage = true;
    jest.clearAllMocks();
});

it("checks once, on the click, and refreshes the list", async () => {
    jest.mocked(configureAdvisories).mockResolvedValue({ enabled: true });
    jest.mocked(getSecurityScan).mockResolvedValue({
        applicationReport: { monitoring: { enabled: true, tracked: 4 } },
    } as any);
    const onChecked = jest.fn();
    render(<AlertsRecheck scan={scan} packages={4} onChecked={onChecked} />);
    expect(configureAdvisories).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Check now"));
    await waitFor(() => expect(onChecked).toHaveBeenCalled());
    expect(configureAdvisories).toHaveBeenCalledTimes(1);
    expect(configureAdvisories).toHaveBeenCalledWith("scan", true);
    expect(getSecurityScan).toHaveBeenCalledWith("scan", { parts: "report" });
    expect(onChecked).toHaveBeenCalledWith({ enabled: true, tracked: 4 });
    // Still on screen when another source stays unchecked: it can run again.
    await waitFor(() =>
        expect(
            screen
                .getByRole("button", { name: "Check now" })
                .hasAttribute("disabled"),
        ).toBe(false),
    );
});

it("asks for someone who manages the repository, with no button", () => {
    mockManage = false;
    render(<AlertsRecheck scan={scan} packages={4} onChecked={jest.fn()} />);
    screen.getByText("Ask someone who can scan this repository to check them.");
    expect(screen.queryByRole("button")).toBeNull();
});

it("can check the packages of a scan that stopped at its spending limit", () => {
    render(
        <AlertsRecheck
            scan={{ ...scan, status: "stopped_by_budget" }}
            packages={4}
            onChecked={jest.fn()}
        />,
    );
    screen.getByRole("button", { name: "Check now" });
    expect(screen.queryByText(/did not finish/)).toBeNull();
});

it("is needed only when nothing looked the packages up", () => {
    expect(advisoriesUnchecked(report())).toBe(true);
    expect(advisoriesUnchecked(report({ catalog: true }))).toBe(false);
    expect(advisoriesUnchecked(report({}, true))).toBe(false);
});

it("says what leaves before the click, and offers no button on a scan that did not finish", () => {
    render(
        <AlertsRecheck
            scan={{ ...scan, status: "failed" }}
            packages={1}
            onChecked={jest.fn()}
        />,
    );
    screen.getByText("1 package found, not checked for vulnerabilities");
    screen.getByText(/private npm names included, to OSV.dev/);
    expect(screen.queryByRole("button")).toBeNull();
});
