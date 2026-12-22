/** @jest-environment jsdom */
import {
    configureAdvisories,
    getSecurityScan,
} from "@services/security-scans/fetch";
import type { SecurityScan } from "@services/security-scans/types";
import { fireEvent, screen } from "@testing-library/react";

import { AlertsRecheck } from "./alerts-recheck";
import { renderWithQuery as render } from "./testing/render-with-query";

let mockManage = true;
jest.mock("@services/permissions/hooks", () => ({
    usePermission: () => mockManage,
}));
jest.mock("@services/security-scans/fetch", () => ({
    configureAdvisories: jest.fn(),
    getSecurityScan: jest.fn(),
}));

const scan = { uuid: "scan", repository: { id: "123" } } as SecurityScan;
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
    render(
        <AlertsRecheck scan={scan} report={report()} onEnabled={onEnabled} />,
    );
    expect(configureAdvisories).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Turn on alerts and re-check"));
    expect(
        await screen.findByText(/checked on the next Dependencies scan/),
    ).toBeTruthy();
    expect(configureAdvisories).toHaveBeenCalledTimes(1);
    expect(configureAdvisories).toHaveBeenCalledWith("scan", true);
    expect(getSecurityScan).toHaveBeenCalledWith("scan", { parts: "report" });
    expect(onEnabled).toHaveBeenCalledWith({ enabled: true, tracked: 4 });
});

it("asks for someone who manages the repository, with no button", () => {
    mockManage = false;
    render(<AlertsRecheck scan={scan} report={report()} />);
    screen.getByText(
        "Ask someone who manages this repository to turn on Dependency alerts.",
    );
    expect(screen.queryByRole("button")).toBeNull();
});

it("stays hidden when a catalog answers or the lookup ran", () => {
    const { container, rerender } = render(
        <AlertsRecheck scan={scan} report={report({ catalog: true })} />,
    );
    expect(container.textContent).toBe("");
    rerender(<AlertsRecheck scan={scan} report={report({}, true)} />);
    expect(container.textContent).toBe("");
});
