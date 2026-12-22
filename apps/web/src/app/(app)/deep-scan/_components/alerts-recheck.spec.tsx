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

it("turns on alerts once and refreshes the monitoring list", async () => {
    jest.mocked(configureAdvisories).mockResolvedValue({ enabled: true });
    jest.mocked(getSecurityScan).mockResolvedValue({
        applicationReport: { monitoring: { enabled: true, tracked: 4 } },
    } as any);
    const onEnabled = jest.fn();
    render(<AlertsRecheck scan={scan} packages={4} onEnabled={onEnabled} />);
    expect(configureAdvisories).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Turn on alerts and check"));
    await waitFor(() => expect(onEnabled).toHaveBeenCalled());
    expect(configureAdvisories).toHaveBeenCalledTimes(1);
    expect(configureAdvisories).toHaveBeenCalledWith("scan", true);
    expect(getSecurityScan).toHaveBeenCalledWith("scan", { parts: "report" });
    expect(onEnabled).toHaveBeenCalledWith({ enabled: true, tracked: 4 });
});

it("asks for someone who manages the repository, with no button", () => {
    mockManage = false;
    render(<AlertsRecheck scan={scan} packages={4} onEnabled={jest.fn()} />);
    screen.getByText(
        "Ask someone who manages this repository to turn on Dependency alerts.",
    );
    expect(screen.queryByRole("button")).toBeNull();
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
            onEnabled={jest.fn()}
        />,
    );
    screen.getByText("1 package found, not checked for vulnerabilities");
    screen.getByText(/private npm names included, to OSV.dev/);
    expect(screen.queryByRole("button")).toBeNull();
});
