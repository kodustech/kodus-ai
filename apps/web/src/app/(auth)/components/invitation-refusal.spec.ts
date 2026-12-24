import { invitationRefusalMessage } from "./invitation-refusal";

describe("invitationRefusalMessage", () => {
    it("tells the holder of a used or removed invitation not to retry", () => {
        expect(invitationRefusalMessage(404)).toMatch(
            /already used or is no longer valid/,
        );
        expect(invitationRefusalMessage(404)).not.toMatch(/try again/i);
    });

    it.each([undefined, 400, 500])(
        "suggests trying again for any other failure (%p)",
        (status) => {
            expect(invitationRefusalMessage(status)).toMatch(/try again/i);
        },
    );
});
