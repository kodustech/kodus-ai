import type { RunPublication } from "../contracts";
import { publicationWarnings, runStatusLine } from "./run-status-line";

const run = (state: string, extra = {}) =>
    ({
        state,
        headSha: "c76abde1111",
        baseSha: "aaaaaaa",
        baseBranch: "main",
        ...extra,
    }) as Parameters<typeof runStatusLine>[0];

describe("runStatusLine", () => {
    it("counts regressions with the duration and the commits", () => {
        expect(runStatusLine(run("regression"), 1, 120_000)).toBe(
            "✕ 1 regression · 2 min 00 s · c76abde vs main",
        );
    });
    it("says a pass in a few words", () => {
        expect(runStatusLine(run("no_regressions"), 0)).toBe(
            "✓ No regressions · c76abde vs main",
        );
    });
    it("says which limit holds a queued Run", () => {
        expect(
            runStatusLine(
                run("queued", {
                    queueWait: { limit: "organization", running: 2, max: 2 },
                }),
                0,
            ),
        ).toBe(
            "Queued · Waiting for a slot: your organization already has 2 Runs in progress (limit 2) · c76abde vs main",
        );
        expect(
            runStatusLine(
                run("queued", { queueWait: { limit: "global", max: 128 } }),
                0,
            ),
        ).toBe(
            "Queued · Waiting for a slot: Kodus is running as many Runs as it allows at once (limit 128) · c76abde vs main",
        );
    });
    it("says no limit once the Run left the queue, or when none was recorded", () => {
        const wait = { limit: "organization", running: 2, max: 2 };
        expect(runStatusLine(run("booting", { queueWait: wait }), 0)).toBe(
            "Booting · c76abde vs main",
        );
        expect(runStatusLine(run("queued", { queueWait: null }), 0)).toBe(
            "Queued · c76abde vs main",
        );
    });
    it("gives the reason of a state with no verdict", () => {
        expect(
            runStatusLine(
                run("cancelled", { reason: "Cancelled by a teammate" }),
                0,
            ),
        ).toContain("Cancelled by a teammate");
    });
});

describe("publicationWarnings", () => {
    const view = (status: string, reason?: string) => ({ status, reason });
    const publication = (check: object, comment: object) =>
        ({
            postsToPullRequest: true,
            check,
            comment,
        }) as unknown as RunPublication;

    it("is empty when everything posted", () => {
        expect(
            publicationWarnings(
                publication(view("published"), view("published")),
            ),
        ).toEqual([]);
    });
    it("warns about a check the token could not write", () => {
        const [w] = publicationWarnings(
            publication(
                view("skipped", "status_permission_missing"),
                view("published"),
            ),
        );
        expect(w.title).toBe(
            "Check not posted: the GitHub token can't write commit statuses.",
        );
        expect(w.fix).toContain("Commit statuses");
    });
    it("warns about a comment the token could not write, and says which permission it needs", () => {
        const [w] = publicationWarnings(
            publication(
                view("published"),
                view("skipped", "comment_permission_missing"),
            ),
        );
        expect(w.title).toBe(
            "Comment not posted: the GitHub token can't write comments on this repository.",
        );
        expect(w.fix).toContain("Pull requests: Read and write");
    });
    it("warns about a failed comment", () => {
        expect(
            publicationWarnings(publication(view("published"), view("failed"))),
        ).toHaveLength(1);
    });
});
