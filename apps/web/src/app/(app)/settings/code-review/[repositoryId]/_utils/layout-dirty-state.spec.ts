import {
    findFirstDirtyFieldOutsidePromptOverrides,
    hasDirtyFieldsOutsidePromptOverrides,
    shouldBlockCodeReviewLayoutNavigation,
} from "./layout-dirty-state";

describe("layout-dirty-state", () => {
    it("does not treat prompt-only dirty fields as shared dirty fields", () => {
        const dirtyFields = {
            v2PromptOverrides: {
                generation: {
                    main: {
                        value: true,
                    },
                },
            },
        };

        expect(
            hasDirtyFieldsOutsidePromptOverrides(dirtyFields, [
                "v2PromptOverrides",
            ]),
        ).toBe(false);
        expect(
            findFirstDirtyFieldOutsidePromptOverrides(dirtyFields, "", [
                "v2PromptOverrides",
            ]),
        ).toBeNull();
        expect(
            shouldBlockCodeReviewLayoutNavigation({
                dirtyFields,
                formIsSubmitting: false,
            }),
        ).toBe(false);
    });

    it("blocks navigation when a shared settings field is dirty", () => {
        const dirtyFields = {
            reviewOptions: {
                security: true,
            },
        };

        expect(
            shouldBlockCodeReviewLayoutNavigation({
                dirtyFields,
                formIsSubmitting: false,
            }),
        ).toBe(true);
    });

    // react-hook-form >= 7.90 reports a list field edited in place as an
    // array of per-item trees, with holes for untouched items.
    it("counts a dirty item inside a list field", () => {
        const dirtyFields = {
            customAgents: { value: [undefined, { name: true }] },
        };

        expect(hasDirtyFieldsOutsidePromptOverrides(dirtyFields)).toBe(true);
        expect(findFirstDirtyFieldOutsidePromptOverrides(dirtyFields)).toBe(
            "customAgents.value.1.name",
        );
        expect(
            shouldBlockCodeReviewLayoutNavigation({
                dirtyFields,
                formIsSubmitting: false,
            }),
        ).toBe(true);
    });

    it("counts a list item marked dirty as a whole", () => {
        expect(
            hasDirtyFieldsOutsidePromptOverrides({ knowledge: { value: [true] } }),
        ).toBe(true);
    });

    it("does not count a list with no dirty item", () => {
        expect(
            hasDirtyFieldsOutsidePromptOverrides({
                customAgents: { value: [undefined, { name: false }] },
            }),
        ).toBe(false);
    });

    it("blocks navigation while the form is submitting", () => {
        expect(
            shouldBlockCodeReviewLayoutNavigation({
                dirtyFields: {},
                formIsSubmitting: true,
            }),
        ).toBe(true);
    });
});
