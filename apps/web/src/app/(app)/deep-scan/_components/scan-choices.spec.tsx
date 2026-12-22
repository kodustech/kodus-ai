/** @jest-environment jsdom */
import { usePackageCheckChoice } from "@services/security-scans/package-check";
import { fireEvent, screen, waitFor } from "@testing-library/react";

import { useAnalysisSelection } from "./application-context";
import {
    PackageCheckOption,
    useScanTarget,
    WhatToCheck,
    WhichAccount,
} from "./scan-choices";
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

describe("the option to check for known vulnerabilities", () => {
    const Option = ({ repositoryId }: { repositoryId?: string }) => {
        const choice = usePackageCheckChoice("t", repositoryId);
        return (
            <>
                <PackageCheckOption
                    choice={choice}
                    repositoryId={repositoryId}
                    disabled={false}
                />
                <button type="button" onClick={() => choice.commit()}>
                    send
                </button>
            </>
        );
    };
    const box = () =>
        screen.getByRole("checkbox", {
            name: "Check for known vulnerabilities",
        }) as HTMLButtonElement;
    const sets = () =>
        mockPost.mock.calls.filter(([, body]) => body.operation === "set");
    const saved = (check: boolean, alerts = false) =>
        mockPost.mockImplementation(async (_url, body) => ({
            data:
                body.operation === "read"
                    ? { check, alerts }
                    : { check: body.check, alerts: false },
        }));

    it("starts off, says what leaves, and saves only when the form is sent", async () => {
        saved(false);
        render(<Option repositoryId="r" />);
        await waitFor(() => expect(box().disabled).toBe(false));
        expect(box().getAttribute("aria-checked")).toBe("false");
        screen.getByText(/only lists the packages.*private npm names.*OSV.dev/);
        fireEvent.click(box());
        expect(sets()).toHaveLength(0);
        fireEvent.click(screen.getByText("send"));
        await waitFor(() => expect(sets()).toHaveLength(1));
        expect(sets()[0][1]).toEqual({
            teamId: "t",
            repositoryId: "r",
            operation: "set",
            check: true,
        });
    });

    it("writes nothing when the saved choice stays, and never carries a pick to another repository", async () => {
        saved(false);
        const view = render(<Option repositoryId="r" />);
        await waitFor(() => expect(box().disabled).toBe(false));
        fireEvent.click(box());
        view.rerender(<Option repositoryId="other" />);
        await waitFor(() => expect(box().disabled).toBe(false));
        expect(box().getAttribute("aria-checked")).toBe("false");
        fireEvent.click(screen.getByText("send"));
        await Promise.resolve();
        expect(sets()).toHaveLength(0);
    });

    it("says that unchecking it also stops the alerts that are on", async () => {
        saved(true, true);
        render(<Option repositoryId="r" />);
        await waitFor(() =>
            expect(box().getAttribute("aria-checked")).toBe("true"),
        );
        expect(screen.queryByRole("note")).toBeNull();
        fireEvent.click(box());
        screen.getByText(/also turns off the vulnerability alerts/);
    });

    it("waits for a repository", () => {
        render(<Option />);
        expect(box().disabled).toBe(true);
        expect(mockPost).not.toHaveBeenCalled();
    });
});
