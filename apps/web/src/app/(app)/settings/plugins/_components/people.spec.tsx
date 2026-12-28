/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { toast } from "@components/ui/toaster/use-toast";
import {
    useAccounts,
    useChooseAccount,
    usePeople,
} from "@services/chat-connections/people";
import {
    act,
    cleanup,
    fireEvent,
    render,
    screen,
    within,
} from "@testing-library/react";

import { People } from "./people";

jest.mock("@services/chat-connections/people");
jest.mock("@services/chat-connections/hooks", () => ({
    useChatConnection: () => ({ data: { workspace: { name: "Acme HQ" } } }),
}));
let mayChange = true;
jest.mock("@services/permissions/hooks", () => ({
    usePermission: () => mayChange,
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

const choose = jest.fn();

beforeEach(() => {
    choose.mockReset();
    mayChange = true;
    jest.mocked(useChooseAccount).mockReturnValue({
        mutate: choose,
        isPending: false,
    } as any);
    jest.mocked(useAccounts).mockReturnValue({
        data: [{ id: "3", name: "bobby" }],
    } as any);
    jest.mocked(usePeople).mockReturnValue({
        data: {
            sources: [
                { source: "git", unavailable: false },
                { source: "slack", unavailable: true },
                { source: "discord", unavailable: false },
            ],
            people: [
                {
                    userId: "bob",
                    name: "Bob",
                    email: "bob@acme.test",
                    accounts: [
                        {
                            source: "git",
                            account: { id: "1", name: "bob-dev" },
                            knownBy: "chosen",
                        },
                        {
                            source: "slack",
                            account: { id: "2", name: "Bob S" },
                            knownBy: "connected",
                        },
                        {
                            source: "discord",
                            account: null,
                            suggestion: { id: "3", name: "bobby" },
                        },
                    ],
                },
            ],
        },
    } as any);
    render(<People />);
});

it("shows who each member is and how that is known", () => {
    const row = screen.getByText("bob@acme.test").closest("tr")!;
    expect(within(row).getByText("bob-dev")).toBeVisible();
    expect(within(row).getByText("Chosen by an owner")).toBeVisible();
    expect(within(row).getByText("Connected by them")).toBeVisible();
    // Theirs to change.
    expect(
        within(row).queryByRole("button", { name: /Bob in Slack/ }),
    ).toBeNull();
    expect(screen.getByText(/Could not read everyone in Slack/)).toBeVisible();
});

it("confirms a suggestion with one click", () => {
    fireEvent.click(
        screen.getByRole("button", { name: "Yes, Bob in Discord is bobby" }),
    );
    expect(choose).toHaveBeenCalledWith(
        { userId: "bob", source: "discord", accountId: "3" },
        expect.anything(),
    );
});

it("says why a choice was refused", () => {
    fireEvent.click(
        screen.getByRole("button", { name: "Yes, Bob in Discord is bobby" }),
    );
    choose.mock.lastCall![1].onError({
        response: { data: { message: "bobby is already ana@acme.test." } },
    });
    expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
            description: "bobby is already ana@acme.test.",
        }),
    );
});

it("says nobody has the name only once it looked, and where", () => {
    const find = (answer: object) => {
        jest.mocked(useAccounts).mockReturnValue({
            data: [],
            ...answer,
        } as any);
        fireEvent.click(
            screen.getByRole("button", {
                name: "Choose another for Bob in Discord",
            }),
        );
        fireEvent.change(screen.getByPlaceholderText("Find in Discord"), {
            target: { value: "ju" },
        });
        act(() => jest.advanceTimersByTime(300));
    };
    jest.useFakeTimers();
    try {
        find({ isPlaceholderData: true });
        expect(screen.getByText("Looking...")).toBeVisible();
        fireEvent.keyDown(screen.getByPlaceholderText("Find in Discord"), {
            key: "Escape",
        });
        find({});
        expect(screen.getByText(/Nobody in Acme HQ has/)).toBeVisible();
    } finally {
        jest.useRealTimers();
    }
});

it("chooses someone else, or undoes the choice", () => {
    const open = () =>
        fireEvent.click(
            screen.getByRole("button", { name: "Bob in Git: bob-dev" }),
        );
    open();
    fireEvent.click(screen.getByRole("option", { name: "bobby" }));
    expect(choose.mock.lastCall![0]).toEqual({
        userId: "bob",
        source: "git",
        accountId: "3",
    });
    open();
    fireEvent.click(screen.getByRole("option", { name: "Undo this choice" }));
    expect(choose.mock.lastCall![0].accountId).toBeNull();
});

it("shows nothing until a chat is connected, or to who may not see it", () => {
    cleanup();
    mayChange = false;
    const { container, rerender } = render(<People />);
    expect(container).toBeEmptyDOMElement();

    mayChange = true;
    jest.mocked(usePeople).mockReturnValue({
        data: { sources: [{ source: "git", unavailable: false }], people: [] },
    } as any);
    rerender(<People />);
    expect(container).toBeEmptyDOMElement();
});
