/** @jest-environment jsdom */
import { getSecurityScan } from "@services/security-scans/fetch";
import type { SecurityScan } from "@services/security-scans/types";
import { fireEvent, render, screen } from "@testing-library/react";

import {
    ApplicationResults,
    cyclone,
    sharedPackages,
} from "./application-context";

jest.mock("@services/security-scans/fetch", () => ({
    getSecurityScan: jest.fn(),
}));
it("exports a dependency graph and links identical versions across repositories", () => {
    const source = {
        repository: { fullName: "org/app", revision: "abc" },
        packages: [
            {
                path: "package-lock.json",
                name: "a",
                version: "1",
                parent: "root",
                advisories: [],
            },
            {
                path: "package-lock.json",
                name: "b",
                version: "2",
                parent: "a@1",
                advisories: [],
            },
        ],
        resources: [],
        partial: false,
    };
    expect(cyclone(source).dependencies).toEqual([
        { ref: "root", dependsOn: ["a@1"] },
        { ref: "a@1", dependsOn: ["b@2"] },
    ]);
    expect(
        sharedPackages({
            sources: [
                source,
                {
                    ...source,
                    repository: { fullName: "org/other", revision: "def" },
                    packages: source.packages.slice(1),
                },
            ],
            partial: false,
            catalog: false,
            buckets: [],
        }),
    ).toEqual([["b@2", new Set(["org/app", "org/other"])]]);
});

it("keeps a saved inventory accessible when the model fails without claiming security coverage", async () => {
    const scan = {
        uuid: "one",
        createdAt: "2026-12-01",
        repository: { fullName: "example/repo" },
        status: "failed",
        contextProfile: "repository",
    } as SecurityScan;
    jest.mocked(getSecurityScan).mockResolvedValueOnce({
        ...scan,
        applicationReport: {
            catalog: false,
            partial: false,
            buckets: [],
            sources: [],
        },
    });
    render(<ApplicationResults scans={[scan]} />);
    const detail = screen.getByText(/Security scan failed/).closest("details")!;
    fireEvent.click(detail.querySelector("summary")!);
    expect(
        await screen.findByText(/Only the inventory is available/),
    ).toBeTruthy();
    expect(getSecurityScan).toHaveBeenCalledWith("one");
});
