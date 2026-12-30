import { descriptionParts } from "./description-parts";

it("ends a part at every sentence mark and line, and keeps the marks", () => {
    expect(
        descriptionParts("Is it safe? No! It logs a key; see v1.2.\nFix it"),
    ).toEqual(["Is it safe?", "No!", "It logs a key;", "see v1.2.", "Fix it"]);
});

it("keeps quotes, list numbers, code and tables together", () => {
    expect(descriptionParts('It says "Stop. Now." twice. Done.')).toEqual([
        'It says "Stop. Now." twice.',
        "Done.",
    ]);
    expect(descriptionParts("1. Rotate it. Then:\n- deploy")).toEqual([
        "1. Rotate it.",
        "Then:",
        "- deploy",
    ]);
    const code = "Use this. Now:\n```\na; b\n```";
    expect(descriptionParts(code)).toEqual([code]);
    const table = "| a. | b |\n| - | - |";
    expect(descriptionParts(table)).toEqual([table]);
});
