/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { TooltipProvider } from "@components/ui/tooltip";
import { useChatConnection } from "@services/chat-connections/hooks";
import {
    useChatNotices,
    useChatPlaces,
    useSetNoticeEvents,
} from "@services/chat-connections/notices";
import {
    useNotificationConfig,
    useRoutingRules,
    useUpsertRoutingRules,
} from "@services/notifications/hooks";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import NotificationsConfigPage from "./page";

jest.mock("@services/chat-connections/hooks");
jest.mock("@services/chat-connections/notices");
jest.mock("@services/notifications/hooks");
jest.mock("@services/permissions/hooks", () => ({
    usePermission: () => true,
}));
jest.mock("@components/ui/toaster/use-toast", () => ({ toast: jest.fn() }));
jest.mock("src/core/providers/selected-team-context", () => ({
    useSelectedTeamId: () => ({ teamId: "team-1" }),
}));

// Radix measures itself; jsdom has neither.
global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
};
Element.prototype.scrollIntoView = jest.fn();

const kody = { id: "C1", name: "kody" };
const dev = { id: "C2", name: "dev" };
const event = (name: string, label: string) => ({
    event: name,
    label,
    category: "code_review",
    criticality: "critical",
    defaultChannels: { email: true },
});
const config = {
    events: [
        { ...event("review.failed", "Review failed"), defaultRoles: ["owner"] },
        {
            ...event("review.skipped", "Review skipped"),
            involved: "the pull request's author",
        },
    ],
    channels: [{ value: "email", label: "Email" }],
    roles: [
        { value: "*", label: "All Roles" },
        { value: "owner", label: "Owner" },
    ],
    criticalities: [{ value: "critical", label: "Critical" }],
    categories: [{ value: "code_review", label: "Code Review" }],
};
const notice = (name: string, label: string) => ({
    event: name,
    label,
    category: "Code Review",
    to: "channel",
});
const events = [
    notice("review.failed", "Review failed"),
    notice("review.skipped", "Review skipped"),
];
const saveChat = jest.fn();
const saveRules = jest.fn();

function show({
    slack = { channel: kody, events } as object | null,
    discord = null as object | null,
} = {}) {
    const of = { slack, discord };
    jest.mocked(useRoutingRules).mockReturnValue({ data: [] } as any);
    jest.mocked(useNotificationConfig).mockReturnValue({
        data: config,
    } as any);
    jest.mocked(useUpsertRoutingRules).mockReturnValue({
        mutateAsync: saveRules,
    } as any);
    jest.mocked(useChatConnection).mockImplementation(
        (platform) =>
            ({
                data: { workspace: of[platform] && { id: "W", name: "Acme" } },
            }) as any,
    );
    jest.mocked(useChatNotices).mockImplementation(
        (platform) => ({ data: of[platform] ?? undefined }) as any,
    );
    jest.mocked(useChatPlaces).mockReturnValue({ data: [kody, dev] } as any);
    jest.mocked(useSetNoticeEvents).mockReturnValue({
        mutateAsync: saveChat,
    } as any);
    render(
        <TooltipProvider>
            <NotificationsConfigPage />
        </TooltipProvider>,
    );
}

const choose = (list: string, option: string) => {
    fireEvent.keyDown(screen.getByRole("combobox", { name: list }), {
        key: "Enter",
    });
    fireEvent.keyDown(screen.getByRole("option", { name: option }), {
        key: "Enter",
    });
};
const save = () =>
    fireEvent.click(screen.getByRole("button", { name: /save/i }));

describe("NotificationsConfigPage", () => {
    beforeEach(() => jest.clearAllMocks());

    it("saves what goes to Slack with the same button, together", async () => {
        show();
        choose("Slack for Review failed", "#dev");
        choose("Slack for Review skipped", "#dev");
        expect(saveChat).not.toHaveBeenCalled();
        save();
        await waitFor(() =>
            expect(saveChat).toHaveBeenCalledWith([
                {
                    platform: "slack",
                    events: ["review.failed", "review.skipped"],
                    to: "channel",
                    channel: "C2",
                },
            ]),
        );
        expect(saveRules).not.toHaveBeenCalled();
    });

    it("says who a direct message is for", () => {
        show();
        const open = (name: string) =>
            fireEvent.keyDown(screen.getByRole("combobox", { name }), {
                key: "Enter",
            });
        open("Slack for Review failed");
        expect(screen.getByText("In private, to owners")).toBeInTheDocument();
        fireEvent.keyDown(
            screen.getByRole("option", { name: "Direct message" }),
            { key: "Enter" },
        );
        open("Slack for Review skipped");
        expect(
            screen.getByText("In private, to the pull request's author"),
        ).toBeInTheDocument();
    });

    it("leaves Slack alone when only an email changes", async () => {
        show();
        fireEvent.click(
            screen.getByRole("switch", { name: "Email for Review failed" }),
        );
        save();
        await waitFor(() => expect(saveRules).toHaveBeenCalled());
        expect(saveChat).not.toHaveBeenCalled();
    });

    it("has Slack in All Roles only", () => {
        show();
        fireEvent.mouseDown(screen.getByRole("tab", { name: "Owner" }), {
            button: 0,
        });
        expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
        expect(screen.getByText(/Slack is set in All Roles/)).toBeVisible();
    });

    it("leads to Plugins while no channel is chosen", () => {
        show({ slack: null, discord: { channel: null, events } });
        expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
        expect(screen.getByText(/in Discord too/)).toBeVisible();
        expect(screen.getByRole("link", { name: "Plugins" })).toHaveAttribute(
            "href",
            "/settings/plugins?tab=chat",
        );
    });

    it("says nothing of either when none is connected", () => {
        show({ slack: null });
        expect(screen.queryByText(/Slack|Discord/)).not.toBeInTheDocument();
    });
});
