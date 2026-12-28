import { BLOCKED_BEFORE_API_MESSAGE } from "src/core/utils/blocked-before-api";

import {
    CodeReviewSettingsBlockedError,
    CodeReviewSettingsValidationError,
    customAgentsSaveErrorMessage,
    logCustomAgentsSaveError,
    reviewSettingsSaveErrorMessage,
} from "./settings-save-conflict";

describe("a save a firewall refused before the API", () => {
    it("shows the firewall message on every settings page", () => {
        expect(
            reviewSettingsSaveErrorMessage(
                new CodeReviewSettingsBlockedError(),
            ),
        ).toBe(BLOCKED_BEFORE_API_MESSAGE);
        expect(
            customAgentsSaveErrorMessage(
                new CodeReviewSettingsBlockedError(),
                "Could not save",
            ),
        ).toBe(BLOCKED_BEFORE_API_MESSAGE);
    });

    it("keeps the page's own message for any other failure", () => {
        expect(
            reviewSettingsSaveErrorMessage(new Error("500")),
        ).toBeUndefined();
        expect(
            customAgentsSaveErrorMessage(new Error("500"), "Could not save"),
        ).toBe("Could not save");
    });

    it("is logged as a warning, not an error", () => {
        const warn = jest
            .spyOn(console, "warn")
            .mockImplementation(() => undefined);
        const error = jest
            .spyOn(console, "error")
            .mockImplementation(() => undefined);

        logCustomAgentsSaveError(
            "save failed",
            new CodeReviewSettingsBlockedError(),
        );

        expect(warn).toHaveBeenCalled();
        expect(error).not.toHaveBeenCalled();
        warn.mockRestore();
        error.mockRestore();
    });
});

describe("reviewSettingsSaveErrorMessage", () => {
    it("shows the API's own Ultra refusal", () => {
        const reason =
            "Ultra review needs three different models set under Ultra models in Routing, so the review mode was not changed.";
        // Beside other validation text, only the Ultra reason shows.
        expect(
            reviewSettingsSaveErrorMessage(
                new CodeReviewSettingsValidationError([
                    "<raw upstream>",
                    reason,
                ]),
            ),
        ).toBe(reason);
    });

    it("keeps any other validation message bounded", () => {
        expect(
            reviewSettingsSaveErrorMessage(
                new CodeReviewSettingsValidationError(["<raw upstream>"]),
            ),
        ).toBe(
            "Some review settings are invalid. Check your changes before saving again.",
        );
    });
});
