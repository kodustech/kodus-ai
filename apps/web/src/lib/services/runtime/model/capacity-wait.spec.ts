import { capacityWaitSentence, stillWaitingForCapacity } from "./capacity-wait";

describe("capacityWaitSentence", () => {
    const at = "2026-11-17T12:00:00.000Z";
    it("names how many hosts are busy and when the first frees at the latest", () => {
        expect(
            capacityWaitSentence({ signature: "no_capacity", at, hosts: 2, nextFreeAt: "2026-11-17T12:03:20.000Z" }),
        ).toBe("All 2 hosts that can run this environment are busy; the first frees in 4 min at the latest.");
        expect(capacityWaitSentence({ signature: "no_capacity", at, hosts: 1 })).toBe(
            "The one host that can run this environment is busy.",
        );
    });
    it("names the memory a host lacks and the Runs ahead", () => {
        expect(
            capacityWaitSentence({ signature: "no_capacity", at, needMb: 14_336, freeMb: 409, ahead: 2 }),
        ).toBe("The host has 0.4 GB of memory free and this machine needs 14 GB; 2 Runs are ahead in line.");
    });
    it("names the organization's cap of shared machines", () => {
        expect(
            capacityWaitSentence({ signature: "org_capacity", at, cap: 8, nextFreeAt: "2026-11-17T12:10:00.000Z" }),
        ).toBe("Your organization is using all 8 machines it may hold on shared Kodus hosts; the first frees in 10 min at the latest.");
    });
    it("says only that the hosts are busy when an older Run carries no numbers, and nothing without a wait", () => {
        expect(capacityWaitSentence({ signature: "no_capacity", at })).toBe(
            "Every host that can run this environment is busy.",
        );
        expect(capacityWaitSentence(undefined)).toBeUndefined();
        expect(capacityWaitSentence(null)).toBeUndefined();
    });
});

describe("stillWaitingForCapacity", () => {
    const at = "2026-11-17T12:00:00.000Z";
    const wait = { signature: "no_capacity", at };

    it("is true while a booting Run's phase is capacity", () => {
        expect(stillWaitingForCapacity({ state: "booting", phase: "capacity", capacityWait: wait })).toBe(true);
        // An older Run carries no wait numbers at all: it still waits.
        expect(stillWaitingForCapacity({ state: "booting", phase: "capacity" })).toBe(true);
    });

    it("closes the phase when the Run moved to a later state or a final one", () => {
        for (const state of ["testing", "no_regressions", "regression", "could_not_boot", "cancelled", "halted"] as const) {
            expect(stillWaitingForCapacity({ state, phase: "capacity", capacityWait: wait })).toBe(false);
        }
    });

    it("closes the phase when the wait was cleared though the phase was not", () => {
        expect(stillWaitingForCapacity({ state: "booting", phase: "capacity", capacityWait: null })).toBe(false);
    });

    it("closes the phase when the phase list has a later phase after capacity", () => {
        const phases = [
            { phase: "capacity", at },
            { phase: "booting", at: "2026-11-17T12:02:00.000Z" },
        ];
        expect(stillWaitingForCapacity({ state: "booting", phase: "capacity", capacityWait: wait }, phases)).toBe(false);
        expect(stillWaitingForCapacity({ state: "booting", phase: "capacity", capacityWait: wait }, phases.slice(0, 1))).toBe(true);
    });

    it("is false for any other phase", () => {
        expect(stillWaitingForCapacity({ state: "booting", phase: "booting" })).toBe(false);
        expect(stillWaitingForCapacity({ state: "booting" })).toBe(false);
    });
});
