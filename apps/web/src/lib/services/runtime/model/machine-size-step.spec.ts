import { machineSizeStepOf } from "./machine-size";

const offer = (unavailable: Record<string, unknown> = {}, defaultPreset: "small" | null = "small") => ({
    defaultPreset,
    unavailable,
});

describe("machineSizeStepOf", () => {
    it("offers the next size up from the saved one", () => {
        expect(machineSizeStepOf("small", offer())).toEqual({ current: "small", next: "medium" });
        expect(machineSizeStepOf("large", offer())).toEqual({ current: "large", next: "xlarge" });
    });

    it("starts from the offer's default when nothing is saved", () => {
        expect(machineSizeStepOf(null, offer())).toEqual({ current: "small", next: "medium" });
    });

    it("skips a size the installation does not offer", () => {
        const step = machineSizeStepOf("small", offer({ medium: { reason: "unserved", message: "no pool" } }));
        expect(step).toEqual({ current: "small", next: "large" });
    });

    it("has no next on the largest size offered", () => {
        expect(machineSizeStepOf("xlarge", offer())).toEqual({ current: "xlarge" });
        const capped = offer({ large: { reason: "plan" }, xlarge: { reason: "plan" } });
        expect(machineSizeStepOf("medium", capped)).toEqual({ current: "medium" });
    });

    it("says nothing without the offer or on the host's own default", () => {
        expect(machineSizeStepOf("small", undefined)).toBeUndefined();
        expect(machineSizeStepOf(null, offer({}, null))).toBeUndefined();
    });
});
