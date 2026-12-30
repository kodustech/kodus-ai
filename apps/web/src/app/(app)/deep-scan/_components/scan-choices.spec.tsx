/** @jest-environment jsdom */
import { useDependenciesChoice } from "@services/security-scans/package-check";
import { fireEvent, screen, waitFor } from "@testing-library/react";

import { NEW_SCAN, useAnalysisSelection } from "./application-context";
import { useScanTarget, WhatToCheck, WhichAccount } from "./scan-choices";
import { renderWithQuery as render } from "./testing/render-with-query";

const id = (n: number) => "c_" + String(n).repeat(32);
const account = (n: number, over: Record<string, unknown> = {}) => ({
    id: id(n),
    name: "QA" + n,
    provider: "aws",
    count: 0,
    verified: true,
    ...over,
});
let mockAccounts: unknown[] = [];
const mockConnections = jest.fn((..._args: unknown[]) => ({
    data: mockAccounts,
}));
jest.mock("@services/security-scans/cloud", () => ({
    providers: { aws: "AWS", azure: "Microsoft Azure", gcp: "Google Cloud" },
    useCloudConnections: (...args: unknown[]) => mockConnections(...args),
}));
let mockManages = true;
jest.mock("@services/permissions/hooks", () => ({
    usePermission: () => mockManages,
}));
const mockPost = jest.fn();
jest.mock("src/core/utils/axios", () => ({
    axiosAuthorized: { post: (...args: unknown[]) => mockPost(...args) },
}));

beforeAll(() => {
    global.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
});
beforeEach(() => {
    mockAccounts = [account(0), account(1), account(2), account(3)];
    mockManages = true;
    mockPost.mockReset();
});

function Form({
    initial,
}: {
    initial?: Parameters<typeof useAnalysisSelection>[0];
}) {
    const choice = useAnalysisSelection(initial);
    const { needsRepository, cloudOnly } = useScanTarget(choice);
    return (
        <>
            <WhatToCheck choice={choice} disabled={false} />
            {choice.cloud && (
                <WhichAccount
                    teamId="t"
                    choice={choice}
                    cloudOnly={cloudOnly}
                    disabled={false}
                />
            )}
            <output>
                {[
                    choice.analyses.join("+") || "nothing",
                    choice.valid ? "ready" : "incomplete",
                    needsRepository ? "repository" : "no repository",
                    choice.contextProfile,
                ].join(" | ")}
            </output>
        </>
    );
}
const state = () => screen.getByRole("status").textContent;
const tick = (name: string) =>
    fireEvent.click(screen.getByRole("checkbox", { name }));

it("starts on all a repository can be checked for, and asks the account only for Cloud", () => {
    render(<Form />);
    expect(state()).toBe(
        "code+supply+infrastructure | ready | repository | repository",
    );
    expect(screen.queryByText("In which account?")).toBeNull();
    tick("Cloud");
    screen.getByText("In which account?");
    expect(state()).toMatch(/\+cloud \| incomplete \| repository/);
    tick("AWS · QA0");
    expect(state()).toMatch(/ready \| repository/);
});

it("asks no repository for Cloud alone, except of who does not manage the accounts", () => {
    const { unmount } = render(<Form initial={{ analyses: ["cloud"] }} />);
    expect(state()).toMatch(/no repository/);
    tick("Code");
    expect(state()).toMatch(/\| repository/);
    unmount();
    mockManages = false;
    render(<Form initial={{ analyses: ["cloud"] }} />);
    expect(state()).toMatch(/\| repository/);
});

it("takes the only connected account by itself, and never one not connected yet", () => {
    mockAccounts = [account(0), account(1, { verified: false })];
    const { unmount } = render(<Form initial={{ analyses: ["cloud"] }} />);
    expect(state()).toBe(`cloud | ready | no repository | ${id(0)}`);
    unmount();
    mockAccounts = [account(1, { verified: false })];
    render(<Form initial={{ analyses: ["cloud"] }} />);
    expect(state()).toMatch(/incomplete/);
    screen.getByText("Finish connecting it");
});

it("reads up to three accounts in one scan", () => {
    render(<Form initial={{ analyses: ["cloud"] }} />);
    for (const n of [0, 1, 2]) tick("AWS · QA" + n);
    expect(state()).toContain([0, 1, 2].map(id).join(","));
    expect(
        (
            screen.getByRole("checkbox", {
                name: "AWS · QA3",
            }) as HTMLButtonElement
        ).disabled,
    ).toBe(true);
    tick("AWS · QA0");
    expect(state()).toContain([1, 2].map(id).join(","));
});

it("keeps a saved environment until it is cleared or replaced", () => {
    render(
        <Form initial={{ analyses: ["cloud"], contextProfile: "staging" }} />,
    );
    expect(state()).toMatch(/ready.*staging/);
    fireEvent.click(screen.getByText("Saved environment · Clear"));
    expect(state()).toMatch(/incomplete/);
    tick("AWS · QA2");
    expect(state()).toContain(id(2));
});

it("says a connection that lists no buckets has nothing to read, for Cloud alone", () => {
    mockAccounts = [account(0, { provider: "gcp", modules: ["posture"] })];
    render(<Form initial={{ analyses: ["cloud"] }} />);
    screen.getByText(/lists no buckets, so there is nothing to read/);
    // With Infrastructure, the buckets come from the repository's Terraform.
    tick("Infrastructure");
    expect(screen.queryByText(/lists no buckets/)).toBeNull();
});

describe("Dependencies, which send package names out", () => {
    const Dependencies = ({
        repositoryId,
        keep,
    }: {
        repositoryId?: string;
        keep?: boolean;
    }) => {
        const { choice, commit, loading } = useDependenciesChoice(
            useAnalysisSelection(keep ? { analyses: ["supply"] } : NEW_SCAN),
            { teamId: "t", repositoryId, keep },
        );
        return (
            <>
                <WhatToCheck choice={choice} disabled={false} />
                <button type="button" onClick={() => commit()}>
                    send
                </button>
                <output>{loading ? "loading" : "ready"}</output>
            </>
        );
    };
    const ticked = () =>
        screen
            .getByRole("checkbox", { name: "Dependencies" })
            .getAttribute("aria-checked") === "true";
    const sets = () =>
        mockPost.mock.calls
            .map(([, body]) => body)
            .filter((body) => body.operation === "set");
    const saved = (of: Record<string, boolean>) =>
        mockPost.mockImplementation(async (_url, body) => ({
            data: {
                check:
                    body.operation === "read"
                        ? !!of[body.repositoryId]
                        : body.check,
                alerts: false,
            },
        }));
    const settled = () => waitFor(() => expect(state()).toBe("ready"));

    it("start off, say what leaves, and save the yes only when the form is sent", async () => {
        saved({});
        render(<Dependencies repositoryId="r" />);
        await settled();
        expect(ticked()).toBe(false);
        screen.getByText(/private npm names included, to OSV.dev/);
        tick("Dependencies");
        expect(ticked()).toBe(true);
        expect(sets()).toHaveLength(0);
        fireEvent.click(screen.getByText("send"));
        await waitFor(() =>
            expect(sets()).toEqual([
                {
                    teamId: "t",
                    repositoryId: "r",
                    operation: "set",
                    check: true,
                },
            ]),
        );
    });

    it("come ticked where they were allowed before, and leaving them out once takes nothing back", async () => {
        saved({ r: true });
        render(<Dependencies repositoryId="r" />);
        expect(state()).toBe("loading");
        await waitFor(() => expect(ticked()).toBe(true));
        tick("Dependencies");
        tick("Code");
        expect(ticked()).toBe(false);
        fireEvent.click(screen.getByText("send"));
        await Promise.resolve();
        expect(sets()).toHaveLength(0);
    });

    it("never carry a tick to another repository, except one made before choosing any", async () => {
        saved({});
        const view = render(<Dependencies />);
        tick("Dependencies");
        view.rerender(<Dependencies repositoryId="r" />);
        await waitFor(() => expect(ticked()).toBe(true));
        view.rerender(<Dependencies repositoryId="other" />);
        await waitFor(() => expect(ticked()).toBe(false));
    });

    it("stay as a saved schedule has them", async () => {
        saved({});
        render(<Dependencies repositoryId="r" keep />);
        await waitFor(() => expect(mockPost).toHaveBeenCalled());
        await settled();
        expect(ticked()).toBe(true);
    });
});
