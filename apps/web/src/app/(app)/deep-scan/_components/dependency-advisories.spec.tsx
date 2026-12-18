/** @jest-environment jsdom */
import { configureAdvisories } from "@services/security-scans/fetch";
import type { SecurityScan } from "@services/security-scans/types";
import { fireEvent, render, screen } from "@testing-library/react";

import { DependencyAdvisories } from "./dependency-advisories";

jest.mock("@services/security-scans/fetch", () => ({
    configureAdvisories: jest.fn(),
}));
jest.mock("@services/permissions/hooks", () => ({ usePermission: () => true }));
const scan = { uuid: "scan", repository: { id: "123" } } as SecurityScan;
it("requires opt-in and shows published IDs for the checked version", async () => {
    jest.mocked(configureAdvisories).mockResolvedValueOnce({
        enabled: true,
        checkedAt: new Date().toISOString(),
        tracked: 1,
        packages: [{ name: "fixture", version: "1.0.0", ids: ["ID-1"] }],
    });
    render(<DependencyAdvisories scan={scan} initial={{ enabled: false }} />);
    expect(screen.getByText(/including private ones/)).toBeTruthy();
    expect(configureAdvisories).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("switch"));
    expect((await screen.findByRole("link")).getAttribute("href")).toBe(
        "https://osv.dev/vulnerability/ID-1",
    );
    expect(configureAdvisories).toHaveBeenCalledWith("scan", true);
});
it("does not report a failed check as clear", () => {
    render(
        <DependencyAdvisories
            scan={scan}
            initial={{ enabled: true, failed: true, tracked: 1 }}
        />,
    );
    expect(screen.getByRole("status")).toBeTruthy();
    expect(screen.queryByText(/No advisories/)).toBeNull();
});
