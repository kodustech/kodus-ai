import { standingApprovalDecision } from "./standing-approval";

const run = (status: string, approvalDecision?: any) =>
    ({ automationExecution: { status }, approvalDecision }) as any;
const approve = { kind: "approve", reason: "All conditions met." } as const;
const hold = { kind: "hold", reason: "No policy matched." } as const;

describe("standingApprovalDecision", () => {
    it("uses the newest run's own decision", () => {
        expect(
            standingApprovalDecision([
                run("success", hold),
                run("success", approve),
            ]),
        ).toBe(hold);
    });

    it("stands on the earlier review when the newest run was skipped", () => {
        expect(
            standingApprovalDecision([
                run("skipped"),
                run("success", approve),
            ]),
        ).toBe(approve);
    });

    it("passes over several skipped or failed runs", () => {
        expect(
            standingApprovalDecision([
                run("skipped"),
                run("error"),
                run("partial_error", approve),
            ]),
        ).toBe(approve);
    });

    it("shows the skipped run's own decision when the check recorded one", () => {
        expect(
            standingApprovalDecision([
                run("skipped", hold),
                run("success", approve),
            ]),
        ).toBe(hold);
    });

    it("shows nothing while a review is running", () => {
        expect(
            standingApprovalDecision([
                run("in_progress"),
                run("success", approve),
            ]),
        ).toBeUndefined();
    });

    it("does not reach past a completed review that decided nothing", () => {
        expect(
            standingApprovalDecision([
                run("success"),
                run("success", approve),
            ]),
        ).toBeUndefined();
    });

    it("shows nothing when no run ever decided", () => {
        expect(
            standingApprovalDecision([run("skipped"), run("skipped")]),
        ).toBeUndefined();
        expect(standingApprovalDecision([])).toBeUndefined();
    });
});
