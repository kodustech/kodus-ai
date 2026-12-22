/** @jest-environment jsdom */
import { getSecurityScan } from "@services/security-scans/fetch";
import type { SecurityScan } from "@services/security-scans/types";
import { fireEvent, screen, waitFor } from "@testing-library/react";

import { useAnalysisSelection } from "./application-context";
import {
    DependencyAlertsNote,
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
let mockScans: SecurityScan[] = [];
jest.mock("@services/security-scans/hooks", () => ({
    useSecurityScans: () => ({ data: mockScans, isFetched: true }),
}));
jest.mock("@services/security-scans/fetch", () => ({
    getSecurityScan: jest.fn(),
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
    mockScans = [];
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

describe("the note on Dependency alerts", () => {
    const scan = {
        uuid: "s",
        repository: { id: "r" },
        analyses: ["supply"],
        status: "completed",
        hasReport: true,
    } as unknown as SecurityScan;
    const show = (report: unknown) => {
        mockScans = [scan];
        (getSecurityScan as jest.Mock).mockResolvedValue({
            applicationReport: report,
        });
        render(<DependencyAlertsNote repositoryId="r" />);
    };

    it("says the packages are listed and not checked while they are off", async () => {
        show({ monitoring: { enabled: false }, catalog: false });
        await screen.findByText(/does not check them for known/);
    });

    it.each([
        ["they are on", { monitoring: { enabled: true }, catalog: false }],
        [
            "a catalog answers",
            { monitoring: { enabled: false }, catalog: true },
        ],
    ])("says nothing when %s", async (_name, report) => {
        show(report);
        await waitFor(() => expect(getSecurityScan).toHaveBeenCalled());
        expect(screen.queryByRole("note")).toBeNull();
    });

    it("says what a first scan leaves out", () => {
        render(<DependencyAlertsNote repositoryId="r" />);
        screen.getByText(/The first scan lists/);
    });
});
