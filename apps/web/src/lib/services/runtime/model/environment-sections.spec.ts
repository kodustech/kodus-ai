import type { EnvironmentSetup, RuntimeEnvironment } from "../contracts";
import { keyErrorLine, settingsTakeaway, setupTakeaway } from "./environment-sections";

const at = "2026-11-10T12:00:00.000Z";
const setup = (patch: Partial<EnvironmentSetup> = {}): EnvironmentSetup => ({
    state: "active",
    steps: [],
    blockers: [],
    requestedAt: at,
    updatedAt: at,
    finishedAt: "2026-11-10T12:04:10.000Z",
    sha: "b".repeat(40),
    ...patch,
});
const repair = (outcome: NonNullable<EnvironmentSetup["repairs"]>[number]["outcome"], n = 1): NonNullable<EnvironmentSetup["repairs"]>[number] => ({
    n,
    max: 3,
    blocker: { kind: "build_failed", signature: "s", title: "The build failed" },
    failedDigest: "d",
    outcome,
    at,
});
const env = (patch: Partial<RuntimeEnvironment> = {}): RuntimeEnvironment => ({
    environmentId: "env-1",
    repositoryId: "r1",
    repositoryName: "acme/shop",
    state: "active",
    ...patch,
});

describe("the last setup, read while its section is closed", () => {
    it("a setup that finished ready says how long it took", () => {
        expect(setupTakeaway(env({ setup: setup() }))).toBe(
            "Finished ready in 4 min 10 s.",
        );
    });

    it("a failed setup says the step it stopped at", () => {
        expect(
            setupTakeaway(
                env({
                    state: "blocked",
                    setup: setup({
                        state: "blocked",
                        steps: [
                            { name: "recipe", state: "done" },
                            { name: "boot", state: "failed" },
                        ] as EnvironmentSetup["steps"],
                    }),
                }),
            ),
        ).toBe("Stopped at Boot on a machine after 4 min 10 s.");
    });

    // Finding (QA): a setup that booted after Kody repaired a failed first attempt showed "Ready" beside
    // "Stopped at Boot on a machine", because the first failed step won over the setup's own state.
    it("a setup that ended ready after a repair says it is ready, and that Kody rewrote the setup file", () => {
        expect(
            setupTakeaway(
                env({
                    setup: setup({
                        repairs: [repair("booted")],
                        steps: [
                            { name: "recipe", state: "done" },
                            { name: "boot", state: "failed" },
                            { name: "recipe", state: "done" },
                            { name: "boot", state: "done" },
                        ] as EnvironmentSetup["steps"],
                    }),
                }),
            ),
        ).toBe("Finished ready in 4 min 10 s, after Kody rewrote the setup file.");
    });

    // Review of #2981: a setup can end ready with a failed step no repair touched.
    it.each([
        ["a refused bake", { name: "bake", state: "failed", detail: "image.bake refused: pr_claim" }],
        ["a refused pool", { name: "pool", state: "failed", detail: "pool refused" }],
        ["a boot retried on a fresh download token", { name: "boot", state: "failed", detail: "download token expired" }],
    ])("a ready setup with %s and no repair just says it is ready", (_label, step) => {
        expect(
            setupTakeaway(
                env({
                    setup: setup({
                        steps: [
                            { name: "recipe", state: "done" },
                            { name: "boot", state: "done" },
                            { name: "ready", state: "done" },
                            step,
                        ] as EnvironmentSetup["steps"],
                    }),
                }),
            ),
        ).toBe("Finished ready in 4 min 10 s.");
    });

    it("counts Kody's rewrites, not the steps they failed", () => {
        expect(
            setupTakeaway(env({ setup: setup({ repairs: [repair("blocked", 1), repair("booted", 2)] }) })),
        ).toBe("Finished ready in 4 min 10 s, after Kody rewrote the setup file 2 times.");
    });

    it("a setup in progress names the step it is on", () => {
        expect(
            setupTakeaway(
                env({
                    state: "setting_up",
                    setup: setup({
                        state: "setting_up" as EnvironmentSetup["state"],
                        finishedAt: undefined,
                        steps: [
                            { name: "recipe", state: "done" },
                            { name: "boot", state: "running" },
                        ] as EnvironmentSetup["steps"],
                    }),
                }),
            ),
        ).toBe("Now: Boot on a machine.");
    });

    it("an environment never set up has nothing recorded", () => {
        expect(setupTakeaway(env())).toBe("No setup recorded yet.");
        expect(setupTakeaway(env({ state: "setup_requested" }))).toBe(
            "Waiting for the Runtime to pick up the request.",
        );
    });
});

describe("the settings, read while their section is closed", () => {
    it("say what each setting is now, the defaults in words", () => {
        expect(
            settingsTakeaway(
                env({
                    machineSize: null,
                    forkPullRequests: "require_approval",
                    pool: {
                        size: 1,
                        setting: null,
                        defaultSize: 1,
                        maxSize: 3,
                    },
                    egressApprovals: [],
                }),
            ),
        ).toBe(
            "Default machine size · forks wait for a maintainer · 1 machine kept ready · no extra outbound hosts",
        );
    });

    it("a chosen size, forks off, no pool and approved hosts", () => {
        expect(
            settingsTakeaway(
                env({
                    machineSize: "large",
                    forkPullRequests: "skip",
                    pool: { size: 0, setting: 0, defaultSize: 1, maxSize: 3 },
                    egressApprovals: [
                        { host: "a.example.com" },
                        { host: "b.example.com" },
                    ] as RuntimeEnvironment["egressApprovals"],
                }),
            ),
        ).toBe(
            "L machines · forks do not run · no machine kept ready · 2 approved outbound hosts",
        );
    });

    it("leaves out what the API does not send, or sends in a shape it does not know", () => {
        expect(settingsTakeaway(env({ egressApprovals: [] }))).toBe(
            "No extra outbound hosts",
        );
        expect(
            settingsTakeaway(
                env({
                    forkPullRequests:
                        "later" as RuntimeEnvironment["forkPullRequests"],
                }),
            ),
        ).toBe("No extra outbound hosts");
    });
});

describe("keyErrorLine", () => {
    // QA, 2026-12-10: a failed setup step showed the whole docker log inline.
    it("picks the line that says why, not Docker's wrapper", () => {
        const log = [
            "#12 [app 5/9] RUN npx --yes some-tool build",
            "#12 2.104 npm ERR! code E404",
            "#12 2.105 npm ERR! 404 Not Found - GET http://mirror.cell.internal:8080/npm/some-tool",
            "ERROR: failed to solve: process \"/bin/sh -c npx --yes some-tool build\" did not complete successfully: exit code: 1",
        ].join("\n");
        expect(keyErrorLine(log)).toBe(
            "#12 2.105 npm ERR! 404 Not Found - GET http://mirror.cell.internal:8080/npm/some-tool",
        );
    });

    // Review of #2981: the cause, not npm's trailer or Docker's wrapper.
    it.each([
        [
            "npm 10 E404",
            [
                "#9 3.1 npm error code E404",
                "#9 3.1 npm error 404 Not Found - GET http://mirror.cell.internal:8080/npm/left-padx",
                "#9 3.1 npm error 404",
                "#9 3.2 npm error A complete log of this run can be found in: /root/.npm/_logs/2026-12-11T10_00_00_000Z-debug-0.log",
                "ERROR: failed to solve: process \"/bin/sh -c npm ci\" did not complete successfully: exit code: 1",
            ],
            "#9 3.1 npm error 404 Not Found - GET http://mirror.cell.internal:8080/npm/left-padx",
        ],
        [
            "npm 9 missing script",
            [
                "#11 0.9 npm ERR! Missing script: \"build\"",
                "#11 0.9 npm ERR! A complete log of this run can be found in: /root/.npm/_logs/x-debug-0.log",
                "ERROR: failed to solve: process \"/bin/sh -c npm run build\" did not complete successfully: exit code: 1",
            ],
            "#11 0.9 npm ERR! Missing script: \"build\"",
        ],
        [
            "Python import",
            [
                "#7 1.2 Traceback (most recent call last):",
                "#7 1.2   File \"/app/manage.py\", line 3, in <module>",
                "#7 1.2 ModuleNotFoundError: No module named 'django'",
                "ERROR: failed to solve: process \"/bin/sh -c python manage.py collectstatic\" did not complete successfully: exit code: 1",
            ],
            "#7 1.2 ModuleNotFoundError: No module named 'django'",
        ],
    ])("picks the cause of %s", (_label, log, cause) => {
        expect(keyErrorLine(log.join("\n"))).toBe(cause);
    });

    it("keeps a short one-line detail as it is, and falls back to the last line", () => {
        expect(keyErrorLine("cell c-1")).toBe("cell c-1");
        expect(keyErrorLine("step one\nstep two")).toBe("step two");
    });

    it("cuts a very long line", () => {
        expect(keyErrorLine(`a\nError: ${"x".repeat(400)}`)).toHaveLength(240);
    });

    it("never leaves half an emoji at the cut", () => {
        // "Error: " is 7 units; 231 x's put the emoji's high half at index 238, the last unit kept.
        const cut = keyErrorLine(`a\nError: ${"x".repeat(231)}😀 rest of the line ${"y".repeat(40)}`);
        expect(cut).toBe(`Error: ${"x".repeat(231)}…`);
    });
});
