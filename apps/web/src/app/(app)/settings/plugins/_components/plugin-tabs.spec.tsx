/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { fireEvent, render, screen } from "@testing-library/react";

import { PluginTabs } from "./plugin-tabs";

jest.mock("next/navigation", () => ({
    useSearchParams: () => new URLSearchParams(window.location.search),
}));
jest.mock("./chat-settings", () => ({
    ChatSettings: ({ platform }: { platform: string }) => <p>{platform}</p>,
}));
jest.mock("./people", () => ({ People: () => <p>who is who</p> }));

const tabs = (
    <PluginTabs>
        <p>the tools</p>
    </PluginTabs>
);

describe("PluginTabs", () => {
    beforeEach(() => window.history.replaceState(null, "", "/"));

    it("opens on the tools", () => {
        render(tabs);
        expect(screen.getByText("the tools")).toBeInTheDocument();
        expect(screen.queryByText("slack")).not.toBeInTheDocument();
    });

    it("opens Slack and Discord from a link to them", () => {
        window.history.replaceState(null, "", "?tab=chat");
        render(tabs);
        expect(screen.getByText("slack")).toBeInTheDocument();
        expect(screen.getByText("discord")).toBeInTheDocument();
        expect(screen.getByText("who is who")).toBeInTheDocument();
        expect(screen.queryByText("the tools")).not.toBeInTheDocument();
    });

    it("keeps the chosen tab in the address", () => {
        render(tabs);
        fireEvent.mouseDown(screen.getByRole("tab", { name: /Slack/ }));
        expect(window.location.search).toBe("?tab=chat");
    });
});
