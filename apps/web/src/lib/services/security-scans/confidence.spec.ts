import { confidenceOf, confidenceText } from "./confidence";

const of = (item: object) => confidenceOf(item as never);

it("is high only for what was confirmed or read as it is", () => {
    const tier = (tier: string) => of({ readiness: { tier } }).level;
    expect(tier("proven")).toBe("high");
    expect(tier("assumes")).toBe("medium");
    expect(tier("recheck")).toBe("medium");
    expect(tier("blocked")).toBe("low");
    expect(of({ key: "image:node", sure: "checked" }).level).toBe("high");
    expect(of({ key: "secret:aws", sure: "checked" }).level).toBe("medium");
    expect(of({ key: "agent:hook", sure: "checked" }).level).toBe("medium");
    expect(of({ key: "package:npm:a@1", sure: "reported" }).level).toBe(
        "medium",
    );
});

it("says the level and why in one line", () => {
    expect(confidenceText(of({ readiness: { tier: "assumes" } }))).toBe(
        "Medium confidence: depends on your setup",
    );
});
