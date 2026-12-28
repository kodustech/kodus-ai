// Kody's repair of an e2e test that fails on main (docs/runtime/e2e-suites.md section 20): what is worth repairing, what the
// product remembers of an attempt, and the ports the repair needs. The repair ends in a pull request a person merges.
import type { OrgTeam } from './ports';

/** What broke the test. `unknown` never opens a pull request. */
export const E2E_REPAIR_CAUSES = ['product_bug', 'outdated_test', 'test_environment', 'unknown'] as const;
export type E2eRepairCause = (typeof E2E_REPAIR_CAUSES)[number];

export interface E2eRepairTest {
    spec: string;
    title: string;
}

/** Tests of one repository that fail on main with the same error: one cause, so one repair. */
export interface E2eRepairCandidate {
    signature: string;
    /** The newest main commit they failed on. */
    mainSha: string;
    tests: E2eRepairTest[];
    /** The error as the runner wrote it (already redacted by the worker); absent when the run kept only its signature. */
    error?: string;
}

/** One failing test as the store holds it, before tests with the same error are put together. */
export interface FailingMainTest extends E2eRepairTest {
    signature: string;
    mainSha: string;
    error?: string;
}

export function groupByError(rows: readonly FailingMainTest[]): E2eRepairCandidate[] {
    const bySignature = new Map<string, E2eRepairCandidate>();
    for (const { spec, title, signature, mainSha, error } of rows) {
        const held = bySignature.get(signature);
        if (held) {
            held.tests.push({ spec, title });
            held.error ??= error;
        } else bySignature.set(signature, { signature, mainSha, tests: [{ spec, title }], ...(error ? { error } : {}) });
    }
    return [...bySignature.values()];
}

export type E2eRepairProof = 'passed' | 'failed' | 'not_run';

/** What one suite run of the repair's pull request said of a spec. */
export interface RepairSuiteResult {
    suiteRunId: string;
    headSha: string;
    results: Array<{ spec: string; status: string; tests: Array<{ title: string; status: string; attempts?: unknown[] }> }>;
}

/**
 * Whether the pull request's own suite proves the repair. Read per test: the suite's check does not say it, because a failure
 * main already has never blocks a pull request, and a spec whose tests were all skipped ends green.
 */
export function proofOf(run: Pick<RepairSuiteResult, 'results'>, tests: readonly E2eRepairTest[]): E2eRepairProof {
    let missing = tests.length === 0;
    for (const { spec, title } of tests) {
        const found = run.results.filter((r) => r.spec === spec).flatMap((r) => r.tests.filter((t) => t.title === title));
        if (found.some((t) => t.status === 'failed')) return 'failed';
        // One clean attempt: a pass after a retry, or one that does not say its attempts, proves nothing about a test that always failed.
        if (!found.length || !found.every((t) => t.status === 'passed' && t.attempts?.length === 1)) missing = true;
    }
    return missing ? 'not_run' : 'passed';
}

export interface E2eRepairConfig {
    /** Environments that opted in; empty: the feature is off. */
    environments: ReadonlyArray<{ organizationId: string; environmentId: string }>;
    /** Attempts per environment per UTC day. */
    perEnvironmentPerDay: number;
}

export const DEFAULT_E2E_REPAIRS_PER_DAY = 2;
export const MAX_E2E_REPAIRS_PER_DAY = 20;

export interface E2eRepairReader {
    /** Tests whose two newest runs on main failed with the same error and that never passed on that commit, oldest failure first. */
    failingOnMain(organizationId: string, environmentId: string, repositoryId: string, limit: number): Promise<FailingMainTest[]>;
    /** The newest finished CI suite run of the pull request, with what it said of `specs`; null when none finished. */
    latestOnPullRequest(organizationId: string, environmentId: string, repositoryId: string, prNumber: number, specs: readonly string[]): Promise<RepairSuiteResult | null>;
}
export const RUNTIME_E2E_REPAIR_READER = Symbol.for('RuntimeApi.E2eRepairReader');

/** A read-only view of the repository at one commit. Nothing of the repository runs in it. */
export interface RepairWorkspace {
    grep(pattern: string, path: string, glob?: string): Promise<string>;
    listDir(path: string, maxDepth: number): Promise<string>;
    close(): Promise<void>;
}
export interface RepairWorkspaces {
    /** Null when this deployment has no sandbox or no clone access for the repository. */
    open(input: OrgTeam & { repositoryId: string; repositoryName: string; branch: string; sha: string }): Promise<RepairWorkspace | null>;
}
export const RUNTIME_REPAIR_WORKSPACES = Symbol.for('RuntimeApi.RepairWorkspaces');

export interface RepairPullRequestComments {
    /**
     * False when the platform did not create it; a throw leaves that unknown. `mayBePosted`: an earlier call may have created
     * it, so the pull request is searched for `marker`, a hidden line of the body, first.
     */
    post(input: OrgTeam & { repositoryId: string; repositoryName: string; prNumber: number; body: string; marker: string; mayBePosted: boolean }): Promise<boolean>;
}
export const RUNTIME_REPAIR_COMMENTS = Symbol.for('RuntimeApi.RepairPullRequestComments');
export const RUNTIME_E2E_REPAIR_CONFIG = Symbol.for('RuntimeApi.E2eRepairConfig');
