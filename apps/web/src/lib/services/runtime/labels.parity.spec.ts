import { BLOCKER_KINDS } from "@libs/runtime/contracts/enums";
import { UNREACHABLE_ONLY_TITLE as RUNTIME_UNREACHABLE_ONLY_TITLE } from "@libs/runtime/run/run-state";
import { REVIEW_AS_CODE_LABEL as RUNTIME_REVIEW_AS_CODE_LABEL } from "@libs/runtime/run/tested-entry-points";

import {
    blockerKindLabel,
    REVIEW_AS_CODE_LABEL,
    UNREACHABLE_ONLY_TITLE,
} from "./labels";

// The web reads the "review as code" outcome from the check title the Runtime writes.
describe("the review-as-code check title", () => {
    it("is the Runtime's", () => {
        expect(UNREACHABLE_ONLY_TITLE).toBe(RUNTIME_UNREACHABLE_ONLY_TITLE);
        // And names it as the diagnosis card does.
        expect(REVIEW_AS_CODE_LABEL).toBe(RUNTIME_REVIEW_AS_CODE_LABEL);
    });
});

// The web's BlockerKind is the runtime's (contracts/enums.ts); this pins its
// labels to every kind the runtime can record.
describe("blocker kind labels", () => {
    it.each(BLOCKER_KINDS.map((k) => [k]))(
        "%s shows words, not its raw name",
        (kind) => {
            expect(blockerKindLabel(kind)).not.toBe(kind);
        },
    );
});
