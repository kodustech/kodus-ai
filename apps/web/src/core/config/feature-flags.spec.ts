import { isListedTo, isLockedFor, isReleasedTo } from "./feature-flags";

describe("whether an entry behind a catalog flag is shown", () => {
    it("an entry behind no flag is always shown", () => {
        expect(isReleasedTo(undefined, {})).toBe(true);
    });

    it("an entry behind kodyRuntime is shown only when the org's flag is on", () => {
        expect(isReleasedTo("kodyRuntime", { kodyRuntime: true })).toBe(true);
        expect(isReleasedTo("kodyRuntime", { kodyRuntime: false })).toBe(false);
        // Flags not loaded yet (or a failed check) hide it.
        expect(isReleasedTo("kodyRuntime", {})).toBe(false);
    });
});

describe("whether an entry behind a catalog flag is listed, and locked", () => {
    it("an entry behind no flag is listed and never locked", () => {
        expect(isListedTo(undefined, {})).toBe(true);
        expect(isLockedFor(undefined, { kodyRuntimeLocked: true })).toBe(false);
    });

    it("Kody Runtime is listed open to an org it is open to", () => {
        const flags = { kodyRuntime: true, kodyRuntimeLocked: false };
        expect(isListedTo("kodyRuntime", flags)).toBe(true);
        expect(isLockedFor("kodyRuntime", flags)).toBe(false);
    });

    it("Kody Runtime is listed locked to an org it is released to without a license", () => {
        const flags = { kodyRuntime: false, kodyRuntimeLocked: true };
        expect(isListedTo("kodyRuntime", flags)).toBe(true);
        expect(isLockedFor("kodyRuntime", flags)).toBe(true);
        // Still not released for the screens that need it open.
        expect(isReleasedTo("kodyRuntime", flags)).toBe(false);
    });

    it("Kody Runtime is not listed to an org it is not released to, or when the flags are not loaded", () => {
        expect(
            isListedTo("kodyRuntime", {
                kodyRuntime: false,
                kodyRuntimeLocked: false,
            }),
        ).toBe(false);
        expect(isListedTo("kodyRuntime", {})).toBe(false);
        expect(isLockedFor("kodyRuntime", {})).toBe(false);
    });

    it("an open answer wins over a stale locked one", () => {
        const flags = { kodyRuntime: true, kodyRuntimeLocked: true };
        expect(isListedTo("kodyRuntime", flags)).toBe(true);
        expect(isLockedFor("kodyRuntime", flags)).toBe(false);
    });

    it("a flag without a locked state is listed only when on", () => {
        expect(
            isListedTo("deepScan", {
                deepScan: false,
                kodyRuntimeLocked: true,
            }),
        ).toBe(false);
        expect(
            isLockedFor("deepScan", {
                deepScan: false,
                kodyRuntimeLocked: true,
            }),
        ).toBe(false);
    });
});
