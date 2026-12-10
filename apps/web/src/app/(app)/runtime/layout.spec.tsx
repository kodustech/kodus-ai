import { Suspense } from "react";
import { notFound, redirect } from "next/navigation";
import { getKodyRuntimeAccess } from "src/core/feature-gate/kody-runtime";
import { captureGateHit } from "src/core/utils/gate-hit";

import KodyRuntimeRepositoryRoute from "../settings/code-review/[repositoryId]/kody-runtime/page";
import { RuntimeLockedPreview } from "./_components/runtime-locked-preview";
import RuntimeLayout from "./layout";

jest.mock("next/navigation", () => ({
    notFound: jest.fn(() => {
        throw new Error("NEXT_NOT_FOUND");
    }),
    redirect: jest.fn(() => {
        throw new Error("NEXT_REDIRECT");
    }),
}));
jest.mock("src/core/feature-gate/kody-runtime", () => ({
    getKodyRuntimeAccess: jest.fn(),
}));
jest.mock("src/core/utils/gate-hit", () => ({ captureGateHit: jest.fn() }));
jest.mock("src/core/utils/get-global-selected-team-id", () => ({
    getGlobalSelectedTeamId: jest.fn(async () => "team-1"),
}));
jest.mock("src/features/ee/subscription/_services/billing/fetch", () => ({
    validateOrganizationLicense: jest.fn(async () => ({
        valid: true,
        planType: "free_byok",
        subscriptionStatus: "active",
    })),
}));

const CHILD = <span data-testid="runtime-page" />;

describe("the Kody Runtime routes", () => {
    beforeEach(() => jest.clearAllMocks());

    it("are not found for an org Kody Runtime is not released to", async () => {
        (getKodyRuntimeAccess as jest.Mock).mockResolvedValue("hidden");
        await expect(RuntimeLayout({ children: CHILD })).rejects.toThrow(
            "NEXT_NOT_FOUND",
        );
        expect(notFound).toHaveBeenCalledTimes(1);
    });

    it("render for an org it is open to", async () => {
        (getKodyRuntimeAccess as jest.Mock).mockResolvedValue("enabled");
        const out = await RuntimeLayout({ children: CHILD });
        expect(out.props.children).toBe(CHILD);
        expect(notFound).not.toHaveBeenCalled();
    });

    it("show the locked preview, not the page, to an org it is released to without a license", async () => {
        (getKodyRuntimeAccess as jest.Mock).mockResolvedValue("locked");
        const out = await RuntimeLayout({ children: CHILD });
        expect(notFound).not.toHaveBeenCalled();
        // Inside a Suspense boundary, as the Cockpit: the license read is slow.
        expect(out.props.children.type).toBe(Suspense);
        expect(out.props.children.props.children.type).toBe(
            RuntimeLockedPreview,
        );
        expect(out.props.children).not.toBe(CHILD);
        expect(out.props.children.props.children).not.toBe(CHILD);
    });

    it("send the old repository settings page to the routing section", async () => {
        await expect(
            KodyRuntimeRepositoryRoute({
                params: Promise.resolve({ repositoryId: "repo/1" }),
            }),
        ).rejects.toThrow("NEXT_REDIRECT");
        expect(redirect).toHaveBeenCalledWith(
            "/settings/code-review/repo%2F1/routing#runtime-routing",
        );
    });
});

describe("the Kody Runtime locked preview", () => {
    beforeEach(() => jest.clearAllMocks());

    it("offers the plan CTA for kody_runtime and records the gate hit with the org's plan", async () => {
        const out = await RuntimeLockedPreview();
        expect(out.props.title).toBe("Unlock Kody Runtime");
        expect(out.props.cta).toEqual(
            expect.objectContaining({
                feature: "kody_runtime",
                surface: "locked_preview",
                planType: "free_byok",
                subscriptionStatus: "active",
                href: expect.any(String),
                label: expect.any(String),
            }),
        );
        expect(captureGateHit).toHaveBeenCalledWith({
            feature: "kody_runtime",
            surface: "locked_preview",
            planType: "free_byok",
            subscriptionStatus: "active",
        });
    });
});
