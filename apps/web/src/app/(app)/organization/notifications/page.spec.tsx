/** @jest-environment jsdom */
import { TooltipProvider } from "@components/ui/tooltip";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import NotificationsConfigPage from "./page";

global.ResizeObserver = class {
    observe = jest.fn();
    unobserve = jest.fn();
    disconnect = jest.fn();
};
const mockSave = jest.fn();
jest.mock("@services/notifications/hooks", () => ({
    useRoutingRules: () => ({ data: [] }),
    useUpsertRoutingRules: () => ({ mutateAsync: mockSave }),
    useNotificationConfig: () => ({
        data: {
            roles: [
                { value: "*", label: "All Roles" },
                { value: "owner", label: "Owner" },
            ],
            categories: [{ value: "deep_scan", label: "Deep Scan" }],
            channels: [
                { value: "email", label: "Email" },
                { value: "in_app", label: "In-App" },
            ],
            criticalities: [{ value: "informational", label: "Informational" }],
            events: [
                {
                    event: "deep_scan.completed",
                    category: "deep_scan",
                    label: "Completed",
                    criticality: "informational",
                    defaultRoles: ["owner"],
                    defaultChannels: { email: true, in_app: true },
                },
            ],
        },
    }),
}));
jest.mock("@components/ui/toaster/use-toast", () => ({ toast: jest.fn() }));
jest.mock("@components/ui/page", () => ({
    Page: new Proxy(
        {
            Header: ({ children }: { children: React.ReactNode }) => (
                <div>{children}</div>
            ),
            SaveActions: () => <button type="submit">Save</button>,
        },
        { get: (target, key) => Reflect.get(target, key) ?? "div" },
    ),
}));
it("shows Deep Scan in notifications and saves a muted Owner override without seeded rules", async () => {
    render(
        <TooltipProvider>
            <NotificationsConfigPage />
        </TooltipProvider>,
    );
    expect(screen.getByText("Deep Scan")).toBeTruthy();
    const email = () =>
        screen.getByRole("switch", { name: "Email for Completed" });
    expect(email().getAttribute("aria-checked")).toBe("false");
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Owner" }), {
        button: 0,
    });
    expect(email().getAttribute("aria-checked")).toBe("true");
    fireEvent.click(email());
    fireEvent.click(
        screen.getByRole("switch", { name: "In-App for Completed" }),
    );
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() =>
        expect(mockSave).toHaveBeenCalledWith([
            {
                event: "deep_scan.completed",
                role: "owner",
                channels: { email: false, in_app: false },
            },
        ]),
    );
});
