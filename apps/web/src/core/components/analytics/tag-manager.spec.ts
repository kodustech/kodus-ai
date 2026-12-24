import { loadsTagManager } from "./tag-manager.client";

jest.mock("@next/third-parties/google", () => ({
    GoogleTagManager: () => null,
}));
jest.mock("next/navigation", () => ({ usePathname: () => "/" }));

describe("Tag Manager never sees a page that carries an emailed token", () => {
    it.each([
        "/confirm-email",
        "/confirm-email/",
        "/invite/abc.def.ghi",
        "/forgot-password/reset",
    ])("is not loaded on %s", (pathname) => {
        expect(loadsTagManager(pathname)).toBe(false);
    });

    it.each(["/", "/sign-in", "/sign-up", "/forgot-password", "/settings/git"])(
        "is still loaded on %s",
        (pathname) => {
            expect(loadsTagManager(pathname)).toBe(true);
        },
    );
});
