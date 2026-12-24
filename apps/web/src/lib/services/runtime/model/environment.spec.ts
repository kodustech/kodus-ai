import { isSetupInFlight, SETUP_IN_FLIGHT_MAX_MS as API_SETUP_IN_FLIGHT_MAX_MS } from "@libs/runtime/api/domain/setup-in-flight";

import type { EnvironmentSetup } from "../contracts";
import {
    activeSetupMs,
    currentSetup,
    currentSetupCommit,
    runsBootFromWords,
    environmentBootMs,
    environmentSetupMs,
    environmentHref,
    environmentNextStep,
    environmentStatus,
    hasEnvironmentMetrics,
    isEnvironmentBusy,
    SETUP_IN_FLIGHT_MAX_MS,
    recipeReauthorWords,
    isNotSetUp,
    lastBootStepIndex,
    plainBootFailure,
    setupActionLabel,
    setupRepairNotes,
    setupStepTitle,
    templateWords,
} from "./environment";

const at = "2026-10-31T00:00:00Z";
const setup = (patch: Partial<EnvironmentSetup> = {}): EnvironmentSetup => ({
    state: "active",
    steps: [],
    blockers: [],
    requestedAt: at,
    updatedAt: at,
    ...patch,
});
/** A minute after `at`: a setup requested or running at `at` is still on its way (isEnvironmentBusy). */
const soon = Date.parse(at) + 60_000;
const blocked = (kind: string) =>
    setup({
        state: "blocked",
        blockers: [{ kind, signature: "s", message: "npm ci failed", at }],
    });

describe("environmentStatus (screens 2 to 4)", () => {
    // The dev cell evicted calcom's build cache at 07:31 and the environment
    // kept saying "Ready" while its PR built cold past the boot's wait.
    it("an active environment whose build cache the cell removed needs a setup again, and says why and when", () => {
        const status = environmentStatus({
            state: "active",
            setup: setup(),
            buildCache: { state: "evicted", evictedAt: "2026-11-13T07:31:31.000Z", cellId: "cell-1", reason: "disk_floor" },
        });
        expect(status).toMatchObject({ label: "Needs setup again", tone: "warning" });
        expect(status.detail).toContain("The build cache of this environment was removed to free disk on 2026-11-13 07:31 UTC.");
        expect(status.detail).toContain("Set up again.");
    });

    it("an evicted build cache says how much space the volume had and what it needs, so the next Run being cold is no mystery", () => {
        const GB = 2 ** 30;
        const status = environmentStatus({
            state: "active",
            setup: setup(),
            buildCache: { state: "evicted", evictedAt: "2026-11-13T07:31:31.000Z", cellId: "cell-1", reason: "disk_floor", freeBytes: 8 * GB, floorBytes: 20 * GB },
        });
        expect(status.detail).toContain("The build cache was not kept: the host's volume has 8 GB free and it needs 20 GB; the next Run starts cold.");
    });

    it("says ready, setting up, a missing secret or a boot failure", () => {
        expect(environmentStatus(undefined)).toMatchObject({
            label: "No environment",
        });
        expect(
            environmentStatus({ state: "active", setup: setup() }),
        ).toMatchObject({ label: "Ready", tone: "success" });
        expect(
            environmentStatus({
                state: "setting_up",
                setup: setup({ state: "setting_up" }),
            }, [], soon),
        ).toMatchObject({ label: "Setting up" });
        expect(environmentStatus({ state: "setup_requested", setupRequestedAt: at }, [], soon)).toMatchObject({
            label: "Setting up",
        });
        // Setups of one organization run a few at a time: a request waiting
        // while another of the organization sets up says so.
        const org = [
            { environmentId: "a", state: "setting_up" as const },
            { environmentId: "b", state: "setup_requested" as const, setupRequestedAt: at },
        ];
        expect(environmentStatus(org[1], org, soon)).toMatchObject({
            label: "Waiting",
            detail: "Waiting for another setup of this organization",
        });
        expect(
            environmentStatus(org[1], [org[1], { environmentId: "c", state: "active" as const }], soon),
        ).toMatchObject({ label: "Setting up" });
        expect(
            environmentStatus({
                state: "blocked",
                setup: blocked("missing_env"),
            }),
        ).toMatchObject({ label: "Needs 1 secret", tone: "warning" });
        expect(
            environmentStatus({
                state: "blocked",
                setup: blocked("toolchain"),
            }),
        ).toMatchObject({
            label: "Boot failed",
            tone: "danger",
            detail: "npm ci failed",
        });
        expect(
            environmentStatus({
                state: "blocked",
                setup: blocked("no_recipe"),
            }),
        ).toMatchObject({ label: "No setup file", tone: "warning" });
        expect(
            environmentStatus({
                state: "blocked",
                setup: blocked("recipe_invalid"),
            }),
        ).toMatchObject({ label: "Invalid setup file", tone: "warning" });
        expect(
            environmentStatus({
                state: "blocked",
                setup: blocked("cell_unavailable"),
            }),
        ).toMatchObject({ label: "No machine connected", tone: "warning" });
    });

    it("blocked because no connected cell gives the isolation it asks: says so, not a failed boot", () => {
        expect(
            environmentStatus({ state: "blocked", setup: blocked("capacity") }),
        ).toMatchObject({
            label: "No suitable machine",
            tone: "warning",
            detail: expect.stringContaining("your repository is not the cause"),
        });
    });

    // QA: four setups that never got a machine read "Boot failed: a host of pool … is starting for this Run".
    it("blocked after waiting the whole wait for a machine: says no machine was free, not a failed boot", () => {
        const waited = setup({
            state: "blocked",
            blockers: [
                {
                    kind: "resources",
                    signature: "no_capacity",
                    message: "no machine was free for 30 min, the setup's whole wait for one; nothing booted and the repository is not the cause (last answer: a host of pool p is starting for this claim; the claim was not started yet)",
                    at,
                },
            ],
        });
        expect(environmentStatus({ state: "blocked", setup: waited })).toMatchObject({
            label: "No machine free",
            tone: "warning",
            detail: expect.stringContaining("your repository is not the cause"),
        });
        expect(
            environmentNextStep({ environmentId: "env-1", state: "blocked", setup: waited } as any),
        ).toMatchObject({ tone: "warning", title: "No machine free", action: { kind: "setup" } });
    });

    // QA: a setup queued 27 min behind the account's only host showed "Setting up" the whole time.
    it("a setup whose boot only waits for a machine says so; once the cell moves past room, it is setting up", () => {
        const progress = (phases: Array<{ phase: string; state: "started" | "done" }>) => ({
            phases: phases.map((p) => ({ ...p, at })),
            lines: [],
            updatedAt: at,
        });
        const waiting = setup({ state: "setting_up", progress: progress([{ phase: "capacity", state: "started" }]) });
        expect(environmentStatus({ state: "setting_up", setup: waiting }, [], soon)).toMatchObject({
            label: "Waiting for a machine",
            tone: "info",
        });
        expect(
            environmentNextStep({ environmentId: "env-1", state: "setting_up", setup: waiting } as any),
        ).toMatchObject({ tone: "info", title: "Waiting for a machine" });
        const booting = setup({
            state: "setting_up",
            progress: progress([
                { phase: "capacity", state: "started" },
                { phase: "build", state: "started" },
            ]),
        });
        expect(environmentStatus({ state: "setting_up", setup: booting }, [], soon)).toMatchObject({ label: "Setting up" });
        expect(environmentStatus({ state: "setting_up", setup: setup({ state: "setting_up" }) }, [], soon)).toMatchObject({ label: "Setting up" });
    });

    // The next step said "The setup did not finish ... Set up again" (the API takes a new request past 3 h, or with no
    // request time) while the badge on the list, the Last setup card, the settings card and the first-run guide still
    // said "Setting up" beside an enabled Set up button.
    it("a setup the API no longer waits for says it did not finish, as the next step does", () => {
        const HOUR = 3_600_000;
        const late = Date.parse(at) + 3 * HOUR + 60_000;
        const requested = { environmentId: "env-1", managed: true, state: "setup_requested" as const, setupRequestedAt: at };
        const running = { environmentId: "env-1", managed: true, state: "setting_up" as const, setup: setup({ state: "setting_up" }) };
        const lostRebuild = { ...requested, setup: setup({ state: "active", requestedAt: "2026-10-30T00:00:00Z" }) };
        for (const env of [requested, running, lostRebuild, { environmentId: "env-1", managed: true, state: "setup_requested" as const }]) {
            const now = env === requested || env === running || env === lostRebuild ? late : soon;
            expect(isEnvironmentBusy(env, now)).toBe(false);
            expect(environmentStatus(env, [], now)).toEqual({
                label: "Setup did not finish",
                tone: "warning",
                detail: environmentNextStep(env as any).detail,
            });
        }
        // Waiting its turn behind another setup of the organization, but past the wait: it did not finish either.
        expect(environmentStatus(requested, [requested, { environmentId: "other", state: "setting_up" as const }], late)).toMatchObject({ label: "Setup did not finish" });
        // Under 3 h it is still setting up.
        expect(environmentStatus(requested, [], late - 2 * 60_000)).toMatchObject({ label: "Setting up", tone: "info" });
        expect(environmentStatus(running, [], late - 2 * 60_000)).toMatchObject({ label: "Setting up", tone: "info" });
    });

    it("an active product row without any setup was never set up", () => {
        expect(environmentStatus({ state: "active" })).toMatchObject({
            label: "Not set up",
            tone: "neutral",
        });
        expect(environmentStatus({})).toMatchObject({ label: "Not set up" });
    });

    it("follows the API's merged state, not an older setup record", () => {
        // A rebuild of a ready environment: the API answers setup_requested
        // while `setup` is still the previous, active one.
        const rebuilding = {
            state: "setup_requested" as const,
            setupRequestedAt: new Date().toISOString(),
            setup: setup({ state: "active" }),
        };
        expect(environmentStatus(rebuilding)).toMatchObject({
            label: "Setting up",
        });
        expect(isEnvironmentBusy(rebuilding)).toBe(true);
        expect(setupActionLabel(rebuilding)).toBe("Setting up…");
        // A new setup that failed is blocked even if an older one was ready.
        expect(
            environmentStatus({
                state: "blocked",
                setup: blocked("toolchain"),
            }),
        ).toMatchObject({ label: "Boot failed" });
    });

    // demo-kodus-ai's size.disk and xfile-review-fixtures' Git API timeout were
    // refused before any machine started, and the list said "Boot failed".
    it.each([
        ["resources", "The recipe requires disk enforcement, which is not supported by this Runtime path; no machine was started."],
        ["git_unavailable", "The Git API did not answer the default branch head; ask for the setup again."],
    ])("a %s refusal before any machine started is Not started, with its own words", (kind, message) => {
        const status = environmentStatus({
            state: "blocked",
            setup: setup({ state: "blocked", blockers: [{ kind, signature: `setup:${kind}`, message, at }] }),
        });
        expect(status).toMatchObject({ label: "Not started", tone: "warning", detail: message });
    });

    it("names the set-up action after what exists", () => {
        expect(setupActionLabel(undefined)).toBe("Set up");
        expect(setupActionLabel({ state: "active" })).toBe("Set up");
        expect(setupActionLabel({ state: "active", setup: setup() })).toBe(
            "Set up again",
        );
        expect(
            setupActionLabel({ state: "blocked", setup: blocked("toolchain") }),
        ).toBe("Set up again");
        expect(isEnvironmentBusy({ state: "active", setup: setup() })).toBe(
            false,
        );
    });

    it("keeps the last ready setup as the current one", () => {
        expect(
            currentSetup({ state: "setup_requested", setup: setup() })?.state,
        ).toBe("active");
        expect(
            currentSetup({ state: "blocked", setup: blocked("toolchain") }),
        ).toBeUndefined();
    });

    // The commit Runs boot from is the active setup's, else the one the setup built the primary repository at, else none.
    it("names the commit Runs boot from, or none when the setup records none", () => {
        const sha = "a1b2c3d4e5f6".padEnd(40, "0");
        expect(
            currentSetupCommit({ setup: setup({ sha, branch: "main" }) }),
        ).toEqual(expect.stringMatching(/^a1b2c3d/));
        expect(
            currentSetupCommit({
                setup: setup({ branch: "main" }),
                repositories: [
                    {
                        repositoryId: "r1",
                        repositoryName: "api",
                        fullName: "acme/api",
                        alias: "api",
                        role: "primary",
                        triggers: true,
                        pairBranches: false,
                        lastSetupSha: sha,
                    },
                ],
            }),
        ).toEqual(expect.stringMatching(/^a1b2c3d/));
        expect(currentSetupCommit({ setup: setup() })).toBeUndefined();
        expect(
            currentSetupCommit({ setup: setup({ sha, state: "blocked" }) }),
        ).toBeUndefined();
    });
});

describe("what Runs boot from, in words", () => {
    const sha = "a1b2c3d4e5f6".padEnd(40, "0");

    // The line never prints a dangling "at ,": the commit joins the line only when one is known.
    it("names the branch and the short commit the setup recorded", () => {
        expect(
            runsBootFromWords({ setup: setup({ sha, branch: "main" }) }),
        ).toBe("Runs boot from main at a1b2c3d");
    });

    it("falls back to the template's main commit when the setup records none", () => {
        expect(
            runsBootFromWords({
                setup: setup({ branch: "main" }),
                template: { mainSha: sha, builtAt: at, commitsBehind: 0 },
            }),
        ).toBe("Runs boot from main at a1b2c3d");
    });

    it("leaves the commit out when no source records one, or one is not a commit id", () => {
        expect(runsBootFromWords({ setup: setup({ branch: "main" }) })).toBe(
            "Runs boot from main",
        );
        expect(
            runsBootFromWords({
                setup: setup({ branch: "main", sha: "undefined" }),
                template: { builtAt: at, commitsBehind: 0 },
            }),
        ).toBe("Runs boot from main");
        expect(runsBootFromWords({ setup: setup({ sha: "  " }) })).toBe(
            "Runs boot from the default branch",
        );
    });

    it("says nothing before a setup finished ready", () => {
        expect(
            runsBootFromWords({ setup: setup({ state: "blocked", sha }) }),
        ).toBeUndefined();
    });
});

describe("environment timings", () => {
    it("boot time sums the boot and ready steps of the last setup", () => {
        const step = (
            name: "boot" | "ready" | "resolve_ref",
            durationMs: number,
        ) => ({
            name,
            state: "done" as const,
            startedAt: at,
            durationMs,
        });
        expect(
            environmentBootMs({
                setup: setup({
                    steps: [
                        step("resolve_ref", 500),
                        step("boot", 100_000),
                        step("ready", 8_000),
                    ],
                }),
            }),
        ).toBe(108_000);
        expect(environmentBootMs({})).toBeUndefined();
    });

    it("boot time leaves out the time the boot step waited for a machine", () => {
        expect(
            environmentBootMs({
                setup: setup({
                    steps: [
                        { name: "boot", state: "done", startedAt: at, durationMs: 1_642_000, capacityWaitMs: 1_630_000 },
                        { name: "ready", state: "done", startedAt: at, durationMs: 8_000 },
                    ],
                }),
            }),
        ).toBe(20_000);
    });

    it("setup time runs from the request to the end", () => {
        expect(
            environmentSetupMs({
                setup: setup({ finishedAt: "2026-10-31T00:01:30Z" }),
            }),
        ).toBe(90_000);
        expect(environmentSetupMs({ setup: setup() })).toBeUndefined();
    });

    it("the setup time is the active setup's, or the last that booted, never a failed one", () => {
        const finished = { finishedAt: "2026-10-31T00:01:30Z" };
        expect(
            activeSetupMs({ setup: setup({ ...finished, state: "active" }) }),
        ).toBe(90_000);
        expect(
            activeSetupMs({ setup: setup({ ...finished, state: "blocked" }) }),
        ).toBeUndefined();
        expect(
            activeSetupMs({
                setup: setup({
                    ...finished,
                    state: "blocked",
                    lastActive: {
                        finishedAt: "2026-10-30T00:00:00Z",
                        totalMs: 42_000,
                        phases: [],
                    },
                }),
            }),
        ).toBe(42_000);
    });
});

describe("environmentNextStep (the top of the environment page)", () => {
    const step = (state: any, s?: EnvironmentSetup) =>
        environmentNextStep({ environmentId: "env-1", state, setup: s });
    const recipe = (patch: Partial<NonNullable<EnvironmentSetup["recipe"]>>) => ({
        path: ".kodus/workspace.yaml",
        sha: "a".repeat(40),
        state: "found" as const,
        ...patch,
    });

    it("never set up: one action, the setup", () => {
        expect(step("active")).toMatchObject({
            title: "Not set up yet",
            action: { kind: "setup" },
        });
        expect(step(undefined).action).toEqual({ kind: "setup" });
    });

    it("setting up: points at the steps, never at another setup", () => {
        // A setup asked for just now: one past the API's 3 h is no longer on its way (isEnvironmentBusy).
        const requestedAt = new Date().toISOString();
        for (const state of ["setup_requested", "setting_up"])
            expect(
                environmentNextStep({ environmentId: "env-1", state, setupRequestedAt: requestedAt, setup: setup({ state: "setting_up", requestedAt }) } as any),
            ).toMatchObject({
                title: "Setting up",
                action: { kind: "link", href: "#setup" },
            });
    });

    it("a setup the API no longer waits for: a warning that offers a new setup, never Ready", () => {
        // A first request lost before any record: `setup_requested`, more than 3 h old, nothing ever booted.
        const old = new Date(Date.now() - (3 * 60 + 1) * 60_000).toISOString();
        for (const env of [
            { environmentId: "env-1", managed: true, state: "setup_requested", setupRequestedAt: old },
            { environmentId: "env-1", managed: true, state: "setting_up", setup: setup({ state: "setting_up", requestedAt: old }) },
            { environmentId: "env-1", managed: true, state: "setup_requested" },
        ])
            expect(environmentNextStep(env as any)).toMatchObject({
                tone: "warning",
                action: { kind: "setup" },
            });
    });

    it("blocked: a missing secret, no recipe, no cell or a failed boot each lead somewhere", () => {
        expect(step("blocked", blocked("missing_env"))).toMatchObject({
            title: "Needs 1 secret",
            action: { label: "Open the blocker", href: "#blockers" },
        });
        expect(step("blocked", blocked("no_recipe")).action).toMatchObject({
            href: "#blockers",
        });
        expect(
            step(
                "blocked",
                setup({
                    state: "blocked",
                    recipe: recipe({
                        state: "absent",
                        inference: { reason: "no_build_files", message: "m" },
                    }),
                }),
            ),
        ).toMatchObject({
            title: "No setup file yet",
            action: { label: "Add a setup file", href: "#recipe" },
        });
        expect(step("blocked", blocked("cell_unavailable")).action).toMatchObject({
            href: "/runtime/environments#cells",
        });
        expect(step("blocked", blocked("recipe_invalid")).action).toMatchObject({
            href: "#setup",
        });
        expect(step("blocked", blocked("boot_timeout"))).toMatchObject({
            tone: "danger",
            detail: "npm ci failed",
            action: { href: "#blockers" },
        });
    });

    it("blocked, but Kody's fix booted the inferred recipe twice: the recipe PR", () => {
        const s = setup({
            state: "blocked",
            blockers: [{ kind: "boot_timeout", signature: "s", message: "x", at }],
            recipe: recipe({ origin: "inferred", content: "version: 1" }),
            learn: {
                tried: [],
                attempts: [],
                proven: {
                    signature: "s",
                    fix: { id: "f", action: "a", label: "a longer health timeout" },
                    digest: "d",
                    cleanBoots: 2,
                    origin: "inferred",
                    content: "version: 1",
                },
            } as any,
        });
        expect(step("blocked", s)).toMatchObject({
            title: "Kody found a fix for the setup file",
            action: { href: "#recipe" },
        });
    });

    it("ready with a recipe Kody wrote: prove it, then add it by PR", () => {
        const once = setup({ recipe: recipe({ origin: "authored", cleanBoots: 1 }) });
        expect(step("active", once).action).toEqual({ kind: "setup" });
        const twice = setup({ recipe: recipe({ origin: "inferred", cleanBoots: 2 }) });
        expect(step("active", twice).action).toMatchObject({ href: "#recipe" });
    });

    it("ready with the repository's recipe: try it on past PRs", () => {
        expect(step("active", setup({ recipe: recipe({}) }))).toMatchObject({
            title: "Ready",
            action: { label: "Simulate on past PRs", href: "#simulation" },
        });
    });
});

describe("an environment known only from earlier Runs", () => {
    const runOnly = {
        environmentId: "h1-pkg-shop-repo",
        repositoryId: "r1",
        managed: false,
        setup: setup(),
    };
    const otherRunOnly = { ...runOnly, environmentId: "h2-pkg-shop-repo" };
    const managed = {
        environmentId: "env-1",
        repositoryId: "r1",
        managed: true,
        state: "active" as const,
    };

    it("offers no setup, and points to the managed environment of its repository when there is one", () => {
        expect(
            environmentNextStep(runOnly, [runOnly, otherRunOnly, managed])
                .action,
        ).toMatchObject({ kind: "link", href: environmentHref("env-1") });
        expect(
            environmentNextStep(runOnly, [runOnly, otherRunOnly]).action,
        ).toBeUndefined();
    });
});

describe("environment page helpers", () => {
    it("links the environment page and its sections", () => {
        expect(environmentHref("env/1")).toBe("/runtime/environments/env%2F1");
        expect(environmentHref("env-1", "recipe")).toBe(
            "/runtime/environments/env-1#recipe",
        );
    });

    it("a new environment has no metric to show", () => {
        expect(hasEnvironmentMetrics(undefined)).toBe(false);
        expect(hasEnvironmentMetrics({ runs7d: 0, egressBlocked: [] })).toBe(false);
        expect(hasEnvironmentMetrics({ runs7d: 2 })).toBe(true);
        expect(
            hasEnvironmentMetrics({ setupBoots: { boots7d: 1, bootRate7d: 1 } }),
        ).toBe(true);
    });
});

describe("plainBootFailure (the boot failure in a table row)", () => {
    const plumbing =
        "compose_up: dockergvisor: build app: docker run --rm --name kodus-build-x1 --runtime runsc --network kodus-claim-ab12 -- … ";
    it("names the Dockerfile line, its command and the exit code", () => {
        expect(
            plainBootFailure(
                `${plumbing}postinstall: Done ------ .kodus/Dockerfile:14 -------------------- 12 | COPY . . 13 | 14 | >>> RUN pnpm install --frozen-lockfile 15 | 16 | RUN pnpm build:api -------------------- error: failed to solve: process "/bin/sh -c pnpm install --frozen-lockfile" did not complete successfully: exit code: 1`,
            ),
        ).toEqual(
            expect.stringMatching(
                /\.kodus\/Dockerfile:14.*RUN pnpm install --frozen-lockfile.*exit code 1/,
            ),
        );
    });

    it("takes the command from the process when the Dockerfile line was cut out", () => {
        expect(
            plainBootFailure(
                `${plumbing}lter=nocodb-sdk 15 | 16 | RUN pnpm build -------------------- error: failed to solve: process "/bin/sh -c pnpm install --frozen-lockfile --filter=nocodb" did not complete successfully: exit code: 1`,
            ),
        ).toEqual(
            expect.stringMatching(
                /pnpm install --frozen-lockfile --filter=nocodb.*exit code 1/,
            ),
        );
    });

    it("says the build stopped with no error line, with what it last printed", () => {
        expect(
            plainBootFailure(
                `${plumbing}#7 7.731 Fetched 82.8 MB in 2s (50.6 MB/s) #7 7.810 (Reading database ...`,
            ),
        ).toMatch(/Reading database \.\.\.$/);
    });

    it("reads a build of any service, not only app", () => {
        expect(
            plainBootFailure(
                'compose_up: dockergvisor: build api: docker run --rm -- … error: failed to solve: process "/bin/sh -c go build ./..." did not complete successfully: exit code: 2',
            ),
        ).toEqual(expect.stringMatching(/go build \.\/\.\.\..*exit code 2/));
    });

    it("leaves any other message as it is", () => {
        expect(
            plainBootFailure("the cell disconnected while the claim was booting"),
        ).toBe("the cell disconnected while the claim was booting");
        expect(plainBootFailure(undefined)).toBeUndefined();
    });
});

describe("environmentNextStep after a recipe Kody wrote failed to boot", () => {
    it("says it in plain words and offers the setup that hands the failure back to Kody", () => {
        const step = environmentNextStep({
            environmentId: "env-1",
            state: "blocked",
            setup: {
                state: "blocked",
                steps: [],
                requestedAt: "2026-11-11T12:00:00.000Z",
                updatedAt: "2026-11-11T12:10:00.000Z",
                recipe: { path: ".kodus/workspace.yaml", sha: "a".repeat(40), state: "found", origin: "authored", content: "version: 1" },
                blockers: [
                    {
                        kind: "compose_up",
                        message:
                            'compose_up: dockergvisor: build app: docker run --rm --name kodus-build-x -- … error: failed to solve: process "/bin/sh -c pnpm install --frozen-lockfile" did not complete successfully: exit code: 1',
                    },
                ],
            },
        } as any);
        expect(step).toMatchObject({
            tone: "danger",
            action: { kind: "setup" },
        });
        // The plain boot failure, and that the next setup hands it back to Kody.
        expect(step.detail).toContain("pnpm install --frozen-lockfile");
        expect(step.detail).toContain("Kody rewrites");
    });
});

describe("environmentNextStep after a setup the recipe Kody wrote never had its chance in", () => {
    const blockedWith = (blocker: { kind: string; signature: string; message: string }) =>
        environmentNextStep({
            environmentId: "env-1",
            state: "blocked",
            setup: {
                state: "blocked",
                steps: [],
                requestedAt: "2026-11-11T12:00:00.000Z",
                updatedAt: "2026-11-11T12:10:00.000Z",
                recipe: { path: ".kodus/workspace.yaml", sha: "a".repeat(40), state: "found", origin: "authored", content: "version: 1" },
                blockers: [{ ...blocker, at: "2026-11-11T12:10:00.000Z" }],
            },
        } as any);

    it.each([
        ["Kodus's platform", { kind: "platform", signature: "setup:ClaimLeaseUnavailableError", message: "the claim lease was lost" }],
        ["a size no cell grants", { kind: "resources", signature: "size_unavailable", message: "no cell grants this size" }],
    ])("%s never says Kody rewrites the recipe", (_name, blocker) => {
        const step = blockedWith(blocker);
        expect(step).toMatchObject({ tone: "warning", title: "The setup stopped before the setup file could boot", action: { kind: "setup" } });
        expect(step.detail).not.toMatch(/rewrites/);
        expect(step.detail).toContain(blocker.message);
    });

    it("no machine free for the whole wait says so, and never says Kody rewrites the recipe", () => {
        const step = blockedWith({ kind: "resources", signature: "no_capacity", message: "no cell had room" });
        expect(step).toMatchObject({ tone: "warning", title: "No machine free", action: { kind: "setup" } });
        expect(step.detail).not.toMatch(/rewrites/);
    });
});

describe("environmentNextStep when no connected cell gives the isolation the setup asks", () => {
    it("points at the cells and never says Kody rewrites the recipe Kody wrote", () => {
        const step = environmentNextStep({
            environmentId: "env-1",
            state: "blocked",
            setup: {
                state: "blocked",
                steps: [],
                requestedAt: "2026-11-11T12:00:00.000Z",
                updatedAt: "2026-11-11T12:10:00.000Z",
                recipe: { path: ".kodus/workspace.yaml", sha: "a".repeat(40), state: "found", origin: "authored", content: "version: 1" },
                blockers: [{ kind: "capacity", signature: "isolation_unavailable", message: "the claim asks for VM isolation", at: "2026-11-11T12:10:00.000Z" }],
            },
        } as any);
        expect(step).toMatchObject({
            tone: "warning",
            title: "No suitable machine",
            action: { label: "Go to hosts", href: "/runtime/environments#cells" },
        });
        expect(step.detail).not.toMatch(/rewrites/);
    });
});

describe("a setup whose own machine the fleet could not start", () => {
    const withHostFailure = (message: string) =>
        ({
            environmentId: "env-1",
            state: "blocked",
            setup: {
                state: "blocked",
                steps: [],
                requestedAt: "2026-11-11T12:00:00.000Z",
                updatedAt: "2026-11-11T12:10:00.000Z",
                recipe: { path: ".kodus/workspace.yaml", sha: "a".repeat(40), state: "found", origin: "authored", content: "version: 1" },
                blockers: [{ kind: "capacity", signature: "host_unavailable", message, at: "2026-11-11T12:10:00.000Z" }],
            },
        }) as any;

    // runo 17/12: the provider refused the machine (Kodus's account) and the status said "connect a machine, go to hosts".
    it("the provider refused it: says it is on Kodus's side, offers nothing to do, never points at the hosts", () => {
        const env = withHostFailure("the host of pool p for this setup could not be started (provider_refused); run it again");
        const status = environmentStatus(env);
        expect(status).toMatchObject({ label: "Kodus could not start a machine", tone: "warning" });
        expect(status.detail).toContain("Kodus's side");
        expect(status.detail).not.toMatch(/isolation|Connect one/);
        const step = environmentNextStep(env);
        expect(step).toMatchObject({ title: "Kodus could not start a machine" });
        expect(step.action).toBeUndefined();
    });

    it("a machine that did not start in time offers a new setup", () => {
        const step = environmentNextStep(withHostFailure("the host of pool p for this setup could not be started (registration_timeout); run it again"));
        expect(step).toMatchObject({ title: "Machine did not start", action: { kind: "setup" } });
    });

    it("a size the account cannot hold points at the machine size", () => {
        const step = environmentNextStep(withHostFailure("the host of pool p for this setup could not be started (account_too_small); run it again"));
        expect(step.action).toMatchObject({ kind: "link", href: "#machine-size" });
    });

    it("no connected machine gives the isolation: still points at the hosts", () => {
        const env = withHostFailure("x");
        env.setup.blockers[0].signature = "isolation_unavailable";
        expect(environmentNextStep(env).action).toMatchObject({ label: "Go to hosts" });
    });
});

describe("a setup refused for the org's machine minutes", () => {
    const refused = {
        environmentId: "env-1",
        state: "blocked",
        setup: {
            state: "blocked",
            steps: [],
            requestedAt: "2026-11-11T12:00:00.000Z",
            updatedAt: "2026-11-11T12:10:00.000Z",
            recipe: { path: ".kodus/workspace.yaml", sha: "a".repeat(40), state: "found", origin: "authored", content: "version: 1" },
            blockers: [{ kind: "resources", signature: "machine_minutes_exhausted", message: "the organization used 100 of its 100 machine minutes today (UTC)", at: "2026-11-11T12:10:00.000Z" }],
        },
    } as any;

    it("says new setups and Runs wait for the daily reset, never that the build failed or that Kody rewrites the recipe", () => {
        const step = environmentNextStep(refused);
        expect(step.tone).toBe("warning");
        expect(step.detail).toMatch(/reset/i);
        expect(step.detail).not.toMatch(/rewrites/);
        expect(step.action).toBeUndefined();
        const status = environmentStatus(refused);
        expect(status.tone).toBe("warning");
        expect(status.detail).toBe(step.detail);
    });
});

describe("isNotSetUp", () => {
    it("is true with no state, or for an active product row with no setup recorded", () => {
        expect(isNotSetUp({ state: undefined, setup: undefined })).toBe(true);
        expect(isNotSetUp({ state: "active", setup: undefined })).toBe(true);
        expect(isNotSetUp({ state: "active", setup: setup() })).toBe(false);
        expect(isNotSetUp({ state: "blocked", setup: undefined })).toBe(false);
    });
});

describe("repairs of Kody's recipe inside a setup", () => {
    const repair = (
        n: number,
        outcome: NonNullable<EnvironmentSetup["repairs"]>[number]["outcome"],
        kind = "toolchain",
    ): NonNullable<EnvironmentSetup["repairs"]>[number] => ({
        n,
        max: 2,
        blocker: {
            kind,
            signature:
                kind === "not_ready"
                    ? "setup:not_ready:app:3000/"
                    : "compose_up",
            title:
                kind === "not_ready"
                    ? "GET / on app:3000 answered 503"
                    : "The project failed to build or start",
        },
        failedDigest: `sha256:${n}`,
        outcome,
        at,
    });

    it("says each rewrite in plain words, with its attempt and the blocker that made it", () => {
        expect(
            setupRepairNotes(
                setup({
                    repairs: [
                        repair(1, "blocked", "not_ready"),
                        repair(2, "booted"),
                    ],
                }),
            ),
        ).toEqual([
            expect.objectContaining({
                key: "repair-1",
                text: expect.stringContaining("attempt 1 of 2"),
                blocker: "GET / on app:3000 answered 503",
            }),
            expect.objectContaining({
                key: "repair-2",
                text: expect.stringContaining("attempt 2 of 2"),
                blocker: "The project failed to build or start",
            }),
        ]);
        expect(
            setupRepairNotes(setup({ repairs: [repair(1, "writing")] }))[0]
                .text,
        ).toContain("attempt 1 of 2");
        expect(
            setupRepairNotes(setup({ repairs: [repair(1, "budget")] }))[0].text,
        ).toContain("the setup's LLM budget is spent");
    });

    it("says Kody was not asked when the machine could not download the repository again", () => {
        expect(
            setupRepairNotes(setup({ repairs: [repair(1, "no_token")] }))[0]
                .text,
        ).toMatch(/not asked.*could not download the repository again/i);
    });

    it("says nothing for a setup that made no repair", () => {
        expect(setupRepairNotes(setup())).toEqual([]);
        expect(setupRepairNotes(undefined)).toEqual([]);
    });

    it("labels a step with the repair it belongs to, and the live progress goes to the last boot", () => {
        expect(setupStepTitle({ name: "boot" })).not.toBe("boot");
        expect(setupStepTitle({ name: "boot", repair: 1 })).toContain(
            "repair 1",
        );
        expect(
            lastBootStepIndex([
                { name: "recipe" },
                { name: "boot" },
                { name: "recipe" },
                { name: "boot" },
                { name: "ready" },
            ]),
        ).toBe(3);
        expect(lastBootStepIndex([{ name: "recipe" }])).toBe(-1);
    });
});

describe("recipeReauthorWords (the recipe card)", () => {
    // demo-nextjs kept its next dev recipe after the author was told to start the
    // production server: the screen now says when the recipe was written again.
    it("says the recipe was updated, kept as it was, or kept because the rewrite failed its checks", () => {
        const reason = "an app with pages starts on its production server (next start, not next dev)";
        expect(recipeReauthorWords({ reauthor: { version: 2, from: 1, reason, outcome: "updated" } })).toBe(`Setup file updated to author v2, written again for its rule: ${reason}.`);
        expect(recipeReauthorWords({ reauthor: { version: 2, from: 1, reason, outcome: "kept" } })).toContain("did not pass its checks, so the setup file that booted stays");
        expect(recipeReauthorWords({ reauthor: { version: 2, from: 1, reason, outcome: "unchanged" } })).toContain("kept as it was under author v2");
        expect(recipeReauthorWords({})).toBeUndefined();
    });

    // demo-nextjs on 2026-11-13: rewritten under v2, the recipe still runs `next dev` (next/font/google), and the card
    // read "Recipe updated to author v2: an app with pages starts on its production server (next start, not next dev)."
    it("never prints the revision's rule as what the recipe does: Kody's notes say that", () => {
        const reason = "an app with pages starts on its production server (next start, not next dev)";
        const notes = "The app imports next/font/google, so it runs next dev.";
        const updated = recipeReauthorWords({ reauthor: { version: 2, from: 1, reason, outcome: "updated" } }, notes);
        expect(updated).toBe(`Setup file updated to author v2. Kody's notes below say what it does now. It was written again for this rule: ${reason}.`);
        expect(recipeReauthorWords({ reauthor: { version: 2, from: 1, reason, outcome: "unchanged" } })).toBe(`Setup file kept as it was under author v2, whose rule is: ${reason}.`);
    });
});

describe("the environment template line", () => {
    const now = Date.parse("2026-11-27T12:00:00Z");
    const t = (over: Partial<NonNullable<Parameters<typeof templateWords>[0]>["template"]> = {}) => ({
        template: { mainSha: "abcdef0123456789", builtAt: "2026-11-24T12:00:00Z", commitsBehind: 0, ...over },
    });

    it("is nothing while the environment has no ready template", () => {
        expect(templateWords(undefined, now)).toBeUndefined();
        expect(templateWords({}, now)).toBeUndefined();
    });
    it("names the main commit the template holds and its age in days", () => {
        const words = templateWords(t(), now)!;
        expect(words).toContain("main abcdef0");
        expect(words).toContain("built 3 days ago");
        expect(words).not.toContain("since");
    });
    it.each([
        ["2026-11-27T11:30:00Z", "built less than an hour ago"],
        ["2026-11-27T07:00:00Z", "built 5 hours ago"],
        ["2026-11-27T11:00:00Z", "built 1 hour ago"],
        ["2026-11-25T13:00:00Z", "built 47 hours ago"],
        ["2026-11-25T12:00:00Z", "built 2 days ago"],
    ])("says a template built at %s as %s", (builtAt, want) => expect(templateWords(t({ builtAt }), now)).toContain(want));
    it("says how many main commits came after it, singular and plural", () => {
        expect(templateWords(t({ commitsBehind: 1 }), now)).toContain(", 1 main commit since.");
        expect(templateWords(t({ commitsBehind: 12 }), now)).toContain(", 12 main commits since.");
    });
    it("says so when the template was built before its main commit was recorded", () => {
        expect(templateWords(t({ mainSha: undefined }), now)).toContain("main commit not recorded");
    });
});


describe("isEnvironmentBusy: the API's rule for a setup on its way", () => {
    // The API takes a new setup request once the one on its way is older than SETUP_IN_FLIGHT_MAX_MS (3 h); the
    // button stayed disabled for ever on a setup whose record never left setting_up.
    const now = Date.parse("2026-12-20T12:00:00Z");
    const ago = (ms: number) => new Date(now - ms).toISOString();
    const HOUR = 3_600_000;

    it("lets a new setup be asked for once the API would take it", () => {
        const stuck = { state: "setting_up" as const, setup: setup({ state: "setting_up", requestedAt: ago(3 * HOUR + 1) }) };
        expect(isEnvironmentBusy(stuck, now)).toBe(false);
        expect(isEnvironmentBusy({ state: "setup_requested", setupRequestedAt: ago(3 * HOUR + 1) }, now)).toBe(false);
        expect(isEnvironmentBusy({ ...stuck, setup: setup({ state: "setting_up", requestedAt: ago(HOUR) }) }, now)).toBe(true);
        expect(isEnvironmentBusy({ state: "setup_requested", setupRequestedAt: ago(HOUR) }, now)).toBe(true);
    });

    it("answers as the API's isSetupInFlight does (the web keeps its own copy of the rule)", () => {
        expect(SETUP_IN_FLIGHT_MAX_MS).toBe(API_SETUP_IN_FLIGHT_MAX_MS);
        const cases = [
            { state: "setting_up" as const, setupRequestedAt: ago(HOUR), setup: setup({ state: "setting_up", requestedAt: ago(HOUR) }) },
            { state: "setup_requested" as const, setupRequestedAt: ago(HOUR), setup: setup({ state: "blocked", requestedAt: ago(5 * HOUR) }) },
            { state: "setup_requested" as const, setupRequestedAt: ago(4 * HOUR), setup: setup({ state: "active", requestedAt: ago(9 * HOUR) }) },
            { state: "setting_up" as const, setup: setup({ state: "setting_up", requestedAt: ago(3 * HOUR - 1) }) },
            { state: "setting_up" as const, setup: setup({ state: "setting_up", requestedAt: ago(3 * HOUR) }) },
        ];
        for (const env of cases) {
            const record = env.setup.requestedAt >= (env.setupRequestedAt ?? "") ? { state: env.state, requestedAt: env.setup.requestedAt } : { state: env.setup.state, requestedAt: env.setup.requestedAt };
            expect(isEnvironmentBusy(env, now)).toBe(isSetupInFlight({ state: env.state, setupRequestedAt: env.setupRequestedAt }, record, new Date(now)));
        }
    });

    it("agrees with the API when an earlier setup ended after the request (the API's merged state is that end)", () => {
        // Product row asked at `asked`; the record is an earlier setup that ended 10 min ago. Past 3 h the API's view
        // shows that end; under 3 h the request is still on its way (the setup it asked for starts after that end).
        const ended = { state: "active", requestedAt: ago(9 * HOUR), finishedAt: ago(10 * 60_000) };
        for (const [asked, merged] of [[ago(4 * HOUR), "active"], [ago(HOUR), "setup_requested"]] as const) {
            const row = { state: "setup_requested", setupRequestedAt: asked };
            const view = { state: merged, setupRequestedAt: asked, setup: setup({ state: "active", requestedAt: ended.requestedAt }) };
            expect(isEnvironmentBusy(view, now)).toBe(isSetupInFlight(row, ended, new Date(now)));
        }
    });

    it("is not busy on a requested row with no request time, as the API takes a new setup for it", () => {
        // The product row is created `setup_requested` before its request writes setupRequestedAt; when that request
        // fails, the row stays so with no time and no setup record, and the API's isSetupInFlight answers false.
        const orphan = { state: "setup_requested" as const };
        expect(isSetupInFlight({ state: orphan.state }, null, new Date(now))).toBe(false);
        expect(isEnvironmentBusy(orphan, now)).toBe(false);
    });
});
