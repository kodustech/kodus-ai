/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import {
    useChatNotices,
    useChatPlaces,
    useSetNoticeChannel,
} from "@services/chat-connections/notices";
import { usePermission } from "@services/permissions/hooks";
import { fireEvent, render, screen } from "@testing-library/react";

import { ChatNotices } from "./chat-notices";

jest.mock("@services/chat-connections/notices");
jest.mock("@services/permissions/hooks");

const kody = { id: "C1", name: "kody" };
const dev = { id: "C2", name: "dev" };
const setChannel = jest.fn();

function show({
    channel = kody as typeof kody | null,
    places = [kody, dev],
    allowed = true,
} = {}) {
    jest.mocked(usePermission).mockReturnValue(allowed);
    jest.mocked(useChatNotices).mockReturnValue({
        data: {
            channel,
            events: [],
        },
    } as any);
    jest.mocked(useChatPlaces).mockReturnValue({ data: places } as any);
    jest.mocked(useSetNoticeChannel).mockReturnValue({
        mutate: setChannel,
    } as any);
    render(<ChatNotices platform="slack" teamId="team-1" />);
}

const choose = (list: string, option: string) => {
    fireEvent.keyDown(screen.getByRole("combobox", { name: list }), {
        key: "Enter",
    });
    fireEvent.keyDown(screen.getByRole("option", { name: option }), {
        key: "Enter",
    });
};

describe("ChatNotices", () => {
    beforeAll(() => {
        Element.prototype.scrollIntoView = jest.fn();
    });
    beforeEach(() => jest.clearAllMocks());

    it("sends nothing until a channel is chosen", () => {
        show({ channel: null });
        expect(
            screen.queryByRole("link", { name: /what arrives/ }),
        ).not.toBeInTheDocument();
        choose("Channel for notifications", "#dev");
        expect(setChannel).toHaveBeenCalledWith("C2", expect.anything());
    });

    it("leads to what arrives once there is a channel", () => {
        show();
        expect(
            screen.getByRole("link", { name: "Choose what arrives" }),
        ).toHaveAttribute("href", "/organization/notifications");
    });

    it("warns when Kody was taken out of the channel", () => {
        show({ places: [dev] });
        expect(screen.getByRole("alert")).toHaveTextContent("#kody");
    });

    it("shows nothing to who may not read these settings", () => {
        show({ allowed: false });
        expect(screen.queryByText("Notifications")).not.toBeInTheDocument();
    });
});
