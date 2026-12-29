import { z } from 'zod';
import { BROWSER_EXPLORE_LIMITS, BrowserExploreRequestSchema, BrowserExploreResultSchema, browserSelectorProblem } from './browser-exploration';
import { MAX_ENVIRONMENT_ACCOUNTS } from './environment-bindings';
import { ROLE_LIMITS } from '@libs/runtime/protocol/recipe';

import { ANY_METHOD, requestMatchesEntryPoint } from '@libs/runtime/entry-points/coverage';
import type { EntryPoint } from '@libs/runtime/entry-points/extract';
import type { AgentClaim } from '@libs/runtime/gate/gate';
import { clipChars } from '@libs/runtime/redaction';
import { CompareFieldSchema, decidesVerdict, type Probe, ProbeSchema } from '@libs/runtime/probe/probe.schema';
import { type IntentAssertion, type ProbeAssertions, ProbeAssertionsSchema, type StatedIntent } from './probe-assertions';
import { probeIssues } from './probe-issue';
import { type Given, GivenSchema, givenProblem, withSnakeCaptures } from './probe-given';

// POST /internal/runtime/plan (ADR-069): the Run's test planner, an agent on
// the product's harness with the org's BYOK (ADR-057). It reads the repository
// at the Run's base sha through the Git integration and plans the probes; a
// shell command on the base machine is the one thing it cannot do there, so
// it asks the worker for it and the worker calls again with the output (a
// round). The checks below run on both sides: the tool returns what they
// refuse to the model, and the worker checks the plan it receives again.

export const RUN_PLAN_PATH = 'internal/runtime/plan';

export const RUN_PLAN_LIMITS = {
    /**
     * Shell commands on the base machine, over all rounds of one plan. 5 left a planner that tried one wrong request per
     * candidate route (method, prefix, credential) with nothing to try the route that runs the change. Their output goes
     * into the later rounds (laterRoundTokens, test-planner.agent.ts), resent on every step: the planner shares what 5 full
     * outputs took between them (RESENT_OUTPUTS), so 8 long outputs leave a later round the room 5 did. The product validates a request against this,
     * so it ships before the runtime-worker, and a product rollback goes with the runtime-worker's.
     */
    maxExplore: 8,
    /**
     * Rounds that ran commands; the round after the last one has no exec tool. Rounds 0, 1 and 2 may spend
     * 80k + 50k + 50k tokens (plannerRoundTokens); more exploring goes into commands, not rounds.
     */
    maxExecRounds: 2,
    /** Observed output of one command the model reads. */
    stdoutChars: 4_000,
    stderrChars: 1_000,
    /** What the agent keeps for itself across a round. */
    notesChars: 4_000,
    diffChars: 20_000,
    /** The PR's own words and the recipe the planner is shown: the worker clips to them, the API validates them. */
    titleChars: 1_024,
    descriptionChars: 4_000,
    recipeChars: 4_000,
    maxTests: 10,
    maxProbes: 30,
    /** Of each base answer the reconnaissance round shows, the start of the body. */
    reconBodyChars: 600,
    /** One doubt the reconnaissance round raises about a probe; the worker clips to it, the API validates it. */
    reconDoubtChars: 300,
    /** Entry candidates per unmapped file the planned response and the report keep. */
    shownCandidates: 8,
} as const;

export const UNMAPPED_PREFIX = 'unmapped:';
/** `GET /api/health`: the form of a route the agent may name for a file with no route of its own. */
const ROUTE = /^[A-Z]{3,7} \/\S{0,1023}$/;
/** `GET /reports?page=2` is the route `GET /reports`; the `?` of an optional segment (`/items/:id?`) is not a query. */
const routeWithoutQuery = <T>(entryPoint: T) => (typeof entryPoint === 'string' ? entryPoint.replace(/\?[^/?].*$/, '') : entryPoint);

export interface PlannedProbe {
    probe: Probe;
    /** Deterministic expectations, kept outside the cell's wire Probe. Absent on legacy plans. */
    assertions?: ProbeAssertions;
    /** The requests that make the data the probe needs (probe-given.ts), kept outside the cell's wire Probe. Absent: none. */
    given?: Given;
    entryPoint: string;
    /**
     * The changed file with no route of its own (an `unmapped` entry point) that
     * the agent says this route reaches. The agent's mapping, shown as such: the
     * route itself is still covered only by the observer's log (S-32).
     */
    via?: string;
    /** The other changed files this same request reaches: the worker sends equal probes once (same-probes.ts). */
    alsoVia?: string[];
    /** An intent probe (docs/runtime/intent-oracle.md): the sentence of the PR it comes from. Absent: the planner's probe. */
    intent?: StatedIntent;
    /** What that sentence says the PR answers, as closed assertions on the PR side (probe-assertions.ts IntentAssertionSchema). */
    intentAssertions?: IntentAssertion[];
}

/** A probe the intent author wrote from the PR's text: never from its code. */
export type IntentProbe = PlannedProbe & Required<Pick<PlannedProbe, 'intent' | 'intentAssertions'>>;

/**
 * A test of the repository the agent asks to run on base and PR. Its result is
 * internal evidence: it can only downgrade the intent of a finding (§4), never
 * create, clear or upgrade one.
 */
export interface PlannedTest {
    id: string;
    /** Repository-relative path of the test file the command runs. */
    path: string;
    command: string;
    /** The mapped entry point the test exercises. */
    entryPoint: string;
}

/**
 * A repository-relative test file path as a command may name it: plain
 * segments only (no glob, no space, no quote, no `.` or `..` segment, no
 * leading slash), so it is one shell word that names one file.
 */
const TEST_PATH = /^(?:\.\/)?[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*(?:\/[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*)*$/;
const plainPath = (p: string) => TEST_PATH.test(p) && !p.replace(/^\.\//, '').split('/').some((s) => s === '.' || s === '..');

/** The test runners a planned test may call, each as the exact words that start the command. */
const JS_RUNNERS = ['jest', 'vitest run', 'vitest', 'mocha', 'playwright test'];
const RUNNER_PREFIXES: ReadonlyArray<{ words: string; flags: ReadonlySet<string>; valued: ReadonlySet<string>; go?: true }> = [
    ...['', 'npx ', 'pnpm exec ', 'yarn ', 'bunx '].flatMap((pre) =>
        JS_RUNNERS.map((r) => ({ words: `${pre}${r}`, flags: new Set(['--runInBand', '-i', '--ci', '--silent', '--verbose', '--run']), valued: new Set(['-t', '--testNamePattern', '--grep', '-g']) })),
    ),
    { words: 'node --test', flags: new Set<string>(), valued: new Set<string>() },
    { words: 'bun test', flags: new Set<string>(), valued: new Set(['-t']) },
    ...['pytest', 'python -m pytest', 'python3 -m pytest'].map((words) => ({ words, flags: new Set(['-q', '-x', '-v', '-vv']), valued: new Set(['-k']) })),
    ...['rspec', 'bundle exec rspec'].map((words) => ({ words, flags: new Set<string>(), valued: new Set<string>() })),
    { words: 'go test', flags: new Set(['-v', '-count=1', '-race']), valued: new Set(['-run']), go: true },
];
/** A value a runner flag such as `-t` or `-run` takes: one plain word, never a path or a shell character. */
const FLAG_VALUE = /^[A-Za-z0-9_^.:-]{1,128}$/;

/**
 * Whether a planned test's command runs exactly its file with a known runner
 * and nothing else (s1-security-crosscut S1-02). The planner reads the PR's
 * diff, so the command is untrusted text that runs in both machines: one shell
 * word per token from a closed set (no `;`, `|`, `$`, quote or redirect), the
 * runner first, the file (for Go, the package directory that holds it)
 * exactly once, and only flags that select or quiet tests. A flag naming a
 * config, a package script (`npm test`, which the repository's
 * package.json decides) and a command that only names the file (`true
 * test/login.spec.ts`) are refused.
 */
export function plannedTestCommandProblem(t: { path: string; command: string }): string | undefined {
    if (!plainPath(t.path)) return 'the test path must be one plain repository-relative file path';
    const command = t.command.trim();
    if (!/^[A-Za-z0-9 ._@+/=^:-]+$/.test(command) || /\s{2,}/.test(command)) return 'the test command must be plain words, with no shell syntax';
    const runner = RUNNER_PREFIXES.filter((r) => command === r.words || command.startsWith(`${r.words} `)).sort((a, b) => b.words.length - a.words.length)[0];
    if (!runner) return 'the test command must start with a known test runner (jest, vitest, mocha, playwright test, node --test, bun test, pytest, rspec, go test)';
    const file = t.path.replace(/^\.\//, '');
    const target = runner.go ? `./${file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '.'}` : file;
    if (runner.go && !/_test\.go$/.test(file)) return 'a go test must name a _test.go file';
    const words = command.slice(runner.words.length).split(' ').filter(Boolean);
    let named = 0;
    for (let i = 0; i < words.length; i++) {
        const w = words[i];
        if (w.replace(/^\.\//, '') === target.replace(/^\.\//, '') || (runner.go && w === target)) {
            named++;
            continue;
        }
        if (runner.flags.has(w)) continue;
        if (runner.valued.has(w) && i + 1 < words.length && FLAG_VALUE.test(words[i + 1]) && !words[i + 1].includes('/')) {
            i++;
            continue;
        }
        return `the test command may only add flags that select or quiet tests, not ${w.slice(0, 64)}`;
    }
    return named === 1 ? undefined : 'the test command must run the file it names, once';
}

export const PlannedTestSchema = z
    .strictObject({
        id: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
        path: z
            .string()
            .min(1)
            .max(1_024)
            .refine((p) => !p.startsWith('/') && !p.split('/').includes('..'), { message: 'test path must be repository-relative' }),
        command: z.string().min(1).max(4_096),
        entryPoint: z.string().min(1).max(512),
    })
    .superRefine((t, ctx) => {
        const problem = plannedTestCommandProblem(t);
        if (problem) ctx.addIssue({ code: 'custom', message: problem });
    });

/** The files of the diff's `unmapped` entry points (not the truncation marker). */
export function unmappedFilesOf(entryPoints: Pick<EntryPoint, 'id' | 'kind'>[]): string[] {
    return [
        ...new Set(
            entryPoints
                .filter((e) => e.kind === 'unmapped' && e.id.startsWith(UNMAPPED_PREFIX) && e.id !== `${UNMAPPED_PREFIX}diff-truncated`)
                .map((e) => e.id.slice(UNMAPPED_PREFIX.length)),
        ),
    ];
}

/**
 * The lines a plan keeps, each as the planner wrote it: a later Run reuses the plan only for files these lines name, so none may stand for a
 * file the planner never declared.
 */
const MAX_CANNOT_PROVE = 200;

/** What the agent says it cannot prove: strings, or {entryPoint|file, reason} items read as "x: reason". */
export function cannotProveOf(raw: unknown): string[] {
    return cannotProveLines(raw).slice(0, MAX_CANNOT_PROVE);
}

/** Every line it gave: what a submission is checked by, so a pull request of more files than a plan keeps lines for can still be accepted. */
function cannotProveLines(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    return raw
        .slice(0, 1_000)
        .map((c: any) => {
            if (typeof c === 'string') return c;
            const what = typeof c?.entryPoint === 'string' ? c.entryPoint : typeof c?.file === 'string' ? c.file : undefined;
            const why = typeof c?.reason === 'string' ? c.reason : typeof c?.why === 'string' ? c.why : undefined;
            return what && why ? `${what}: ${why}` : undefined;
        })
        .filter((c): c is string => !!c)
        .map((c) => clipChars(c, 500));
}

/**
 * A service of the environment's compose project that serves the code an entry point or file is about, on a port the
 * recipe does not expose (so no probe can reach it). Structured by design: the planner's prose about it never travels.
 */
export interface UnreachableTarget {
    entryPoint: string;
    service: string;
    port: number;
}

export const UNREACHABLE_SERVICE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_UNREACHABLE = 8;

/**
 * Why the planner left an entry point or file without a probe, as a closed word (its `cannotProve` text stays for the
 * comment). Only `no_request_reaches` may let a Run's check be neutral (run-state.ts onlyUnreachableLeft); a missing
 * cause never does. could_not_trace: it searched and found no route; needs_login: the environment declares no test
 * login or credential; port_not_target: a service on a port no target covers, a webhook handler included; job_only:
 * only a queue consumer, a scheduled job, an LLM call or a webhook no service of the environment serves reaches it, so
 * no probe can reach it from outside (a test account cannot help; a webhook a target serves is a route and gets a
 * probe); other: anything else.
 */
export const CANNOT_PROVE_CAUSES = ['no_request_reaches', 'could_not_trace', 'needs_login', 'port_not_target', 'job_only', 'other'] as const;
export type CannotProveCause = (typeof CANNOT_PROVE_CAUSES)[number];
export interface DeclinedCause {
    entryPoint: string;
    cause: CannotProveCause;
}

/**
 * The causes a runtime-worker built before `job_only` accepts in a plan's `declinedCauses` (its schema is a strict enum
 * of them, and it refuses the whole plan for any other). The API answers with these there, and with every cause in
 * `allDeclinedCauses`, which such a worker strips and a newer one reads instead. A cause added later goes only in
 * `allDeclinedCauses` too.
 */
export const LEGACY_CANNOT_PROVE_CAUSES = ['no_request_reaches', 'could_not_trace', 'needs_login', 'port_not_target', 'other'] as const satisfies readonly CannotProveCause[];

/** The planner's causes as an older runtime-worker reads them: a cause it does not know becomes `other`. */
export function legacyDeclinedCauses(causes: readonly DeclinedCause[]): DeclinedCause[] {
    return causes.map((d) => ((LEGACY_CANNOT_PROVE_CAUSES as readonly string[]).includes(d.cause) ? d : { ...d, cause: 'other' }));
}

/**
 * The planner's closed causes, {file|entryPoint, cause}, kept only for an entry point or unmapped file of the diff,
 * once each. An id given conflicting causes keeps the first cause that is not `no_request_reaches`: the planner was not
 * sure no request reaches it. The list holds 50 ids; later entries still downgrade an id already in it.
 */
export function declinedCausesOf(raw: unknown, scope: Pick<PlanScope, 'mapped' | 'unmappedFiles'>): DeclinedCause[] {
    if (!Array.isArray(raw)) return [];
    const out: DeclinedCause[] = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const { file, entryPoint, cause } = item as Record<string, unknown>;
        const what = typeof entryPoint === 'string' ? entryPoint : typeof file === 'string' ? file : undefined;
        if (!what || !(CANNOT_PROVE_CAUSES as readonly unknown[]).includes(cause)) continue;
        const name = what.startsWith(UNMAPPED_PREFIX) ? what.slice(UNMAPPED_PREFIX.length) : what;
        const id = scope.mapped.includes(what) ? what : scope.unmappedFiles.includes(name) ? `${UNMAPPED_PREFIX}${name}` : undefined;
        if (!id) continue;
        const seen = out.find((o) => o.entryPoint === id);
        if (seen) {
            if (seen.cause === 'no_request_reaches') seen.cause = cause as CannotProveCause;
            continue;
        }
        if (out.length < 50) out.push({ entryPoint: id, cause: cause as CannotProveCause });
    }
    return out;
}

/** What the agent says is served on a port no target covers: {file|entryPoint, service, port}, shape-checked, for something the diff changes. */
export function unreachableTargetsOf(raw: unknown, scope: Pick<PlanScope, 'mapped' | 'unmappedFiles'>): UnreachableTarget[] {
    if (!Array.isArray(raw)) return [];
    const out: UnreachableTarget[] = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const { file, entryPoint, service, port } = item as Record<string, unknown>;
        const what = typeof entryPoint === 'string' ? entryPoint : typeof file === 'string' ? file : undefined;
        if (!what || typeof service !== 'string' || !UNREACHABLE_SERVICE.test(service)) continue;
        if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) continue;
        const name = what.startsWith(UNMAPPED_PREFIX) ? what.slice(UNMAPPED_PREFIX.length) : what;
        const id = scope.mapped.includes(what) ? what : scope.unmappedFiles.includes(name) ? `${UNMAPPED_PREFIX}${name}` : undefined;
        if (!id || out.some((o) => o.entryPoint === id)) continue;
        out.push({ entryPoint: id, service, port });
        if (out.length === MAX_UNREACHABLE) break;
    }
    return out;
}

/**
 * The pairs that hold against the environment: the service is one the Run's machines booted, and the recipe does not
 * already expose it on that port. Anything else is the planner's mistake and is dropped, never reported.
 */
export function validUnreachableTargets(items: readonly UnreachableTarget[], env: { booted: readonly string[]; exposed: readonly { service: string; port: number }[] }): UnreachableTarget[] {
    return items.filter((i) => env.booted.includes(i.service) && !env.exposed.some((e) => e.service === i.service && e.port === i.port));
}

/** Why a screen has no probe when the app holds a secret; the developer reads it in cannotProve. */
export const NO_BROWSER_WITH_APP_SECRET = 'no browser opens on a machine whose application holds a secret (an App variable of the environment), because the page could show it';

export interface PlanScope {
    /** The names of the probe roles the recipe declares: a probe or a given request naming another is refused. Absent: none declared. */
    roles?: string[];
    /** Of `roles`, the test accounts Kody signs in as (kind 'session'): the only ones a browser probe may name. Absent: none. */
    sessionRoles?: string[];
    /** Ids of the diff's entry points the extractor mapped (routes, jobs, CLIs). */
    mapped: string[];
    /** Changed files with no route of their own. */
    unmappedFiles: string[];
    /**
     * The entry finder's candidates per unmapped file: the route that serves it ("POST /order"), the path it is
     * reached at when it differs from the route (the Firebase emulator path), and whether its handler calls the
     * changed function. Absent for a file: the finder knew nothing, and nothing is refused for it.
     */
    reach?: Record<string, ReachCandidate[]>;
    /** The changed files and the diff text: what the 401/403 check reads to tell a change to authentication itself. Absent: that check is off. */
    changedPaths?: string[];
    diff?: string;
    /** The run's http targets: a browser probe naming another target is refused. Absent: that check is off. */
    httpTargets?: { service: string; port: number }[];
    /** The app holds a secret (Claim.holdsAppSecret): the machine refuses browsers and commands, so neither a browser probe nor a repository test is kept. */
    holdsAppSecret?: boolean;
}

export interface ReachCandidate {
    route: string;
    urlPath?: string;
    calls: 'yes' | 'no' | 'unknown';
}

const AUTH_WORDS = /auth|middleware|guard|permission|session|token|login/i;

/** Whether the diff changes authentication: a changed file named like it, or a changed line or hunk header that names it. */
export function diffTouchesAuthentication(changedPaths: readonly string[], diff: string): boolean {
    if (changedPaths.some((p) => AUTH_WORDS.test(p))) return true;
    return diff.split('\n').some((l) => (/^[+-](?![+-]{2})/.test(l) || l.startsWith('@@')) && AUTH_WORDS.test(l));
}

/** Whether a request (method and path, query cut) is one a candidate serves: its route (mounts allowed) or its urlPath (an unknown `<project>` takes any one segment). */
function requestReaches(c: ReachCandidate, method: string, path: string): boolean {
    const m = c.route.split(' ')[0];
    if (m !== ANY_METHOD && m !== method) return false;
    const route = path.split('?')[0].split('#')[0] || '/';
    const req = { method, route };
    // The functions emulator serves a route at /<project>/<region>/<function>/<route>, whatever the project id.
    const emulated = /^\/[^/]+\/[a-z]+-[a-z]+\d+\/[^/]+(\/.*)?$/.exec(route);
    if (emulated && requestMatchesEntryPoint(c.route, { method, route: emulated[1] ?? '/' })) return true;
    return requestMatchesEntryPoint(c.route, req) || (c.urlPath !== undefined && requestMatchesEntryPoint(`${m} ${c.urlPath.replace(/<project>/g, ':project')}`, req));
}

export interface CheckedPlan {
    probes: PlannedProbe[];
    tests: PlannedTest[];
    claims: AgentClaim[];
    cannotProve: string[];
    /** Items the checks refused, with why (schema messages, no repository text). */
    rejected: { reason: string }[];
    /** Probes kept but labelled `unmapped`: their entry point is neither in the diff nor a route with a known `via`. */
    unlabelled: string[];
    /** What a `cannotProve` line names without saying why. */
    unexplained?: string[];
    /** Entry points and unmapped files with no probe and no `cannotProve` line. */
    missing: string[];
    /** Where the code under test is served on a port no target covers (shape-checked; the worker checks it against the booted services). */
    unreachable: UnreachableTarget[];
    /** The closed cause of each `cannotProve` entry the planner gave one for (declinedCausesOf). */
    declinedCauses: DeclinedCause[];
    /** The planner's one sentence of what the PR changes: one line, cut; absent when it wrote none. */
    changeIntent?: string;
}

/** The longest intent sentence a plan and a report carry. */
export const CHANGE_INTENT_MAX = 200;

/** The planner's intent sentence as the plan keeps it: text only, on one line, cut; nothing when it is not text or is blank. */
export function changeIntentOf(raw: unknown): { changeIntent?: string } {
    if (typeof raw !== 'string') return {};
    const flat = raw.replace(/\s+/g, ' ').trim().slice(0, CHANGE_INTENT_MAX).trim();
    return flat ? { changeIntent: flat } : {};
}

/** Whether a `cannotProve` line names this entry point or file ("<it>: why"). */
export const lineNames = (line: string, what: string) => line === what || line.startsWith(`${what}:`) || line.startsWith(`${what} `);

/** A `cannotProve` line for every file below a folder: "<folder>/: why", two folders deep at least. */
const FOLDER_LINE = /^((?:[^\s:/]+\/){2,})(?:\*{1,2})?\s*:/;
/** Whether a line gives the reason of an entry point or file, by its name or, for a file, by a folder above it. */
export const lineCovers = (line: string, what: string) => {
    const file = what.startsWith(UNMAPPED_PREFIX) ? what.slice(UNMAPPED_PREFIX.length) : what;
    if (lineNames(line, file) || lineNames(line, `${UNMAPPED_PREFIX}${file}`)) return true;
    const folder = FOLDER_LINE.exec(line.startsWith(UNMAPPED_PREFIX) ? line.slice(UNMAPPED_PREFIX.length) : line)?.[1];
    return !!folder && file.startsWith(folder);
};

/** What a `cannotProve` line is about when it gives no reason: nothing after the name, or one word ("x", "n/a"). */
function namedWithoutReason(line: string): string | undefined {
    const route = /^[A-Z]+ \S+/.exec(line)?.[0];
    const name = route?.replace(/:$/, '') ?? line.split(/:?\s|:$/)[0];
    return line.slice(name.length).replace(/^:/, '').trim().split(/\s+/).length < 2 ? name : undefined;
}

/** A path parameter in the notation of a route's declaration ({id}, :id, <id>, <int:id>), whatever the framework. */
const DECLARED_PARAMETER = /(?<!\{)\{[A-Za-z_][^{}/]*\}(?!\})|(?<=\/):[A-Za-z_]\w*|<[A-Za-z_][^<>/]*>/;

/**
 * A request whose path still holds the declaration's parameter: the app answers 404 on both sides, which reads as "no
 * difference". The query is left out: a JSON filter there is a value.
 */
function unfilledPathProblem(path: string): string | undefined {
    const found = DECLARED_PARAMETER.exec(path.split('?')[0])?.[0];
    return found ? `the path holds the route's parameter ${found}, not a value; put a real value there (one the seed or the environment holds, or one a given request creates and captures as {{name}})` : undefined;
}

/**
 * An item whose entryPoint and via were written inside its probe ({probe: {entryPoint, via, id, spec}}) labelled as
 * if written beside it: the strict probe schema refused the whole probe for those two keys, and a plan whose last
 * submission stood without it left the route untested (kr-shop#51: two regressions missed). A label the item itself
 * carries wins; any other unknown key inside the probe is still refused.
 */
function withInnerLabels(item: any): any {
    const inner = item?.probe;
    if (!inner || typeof inner !== 'object' || Array.isArray(inner) || !('entryPoint' in inner || 'via' in inner)) return item;
    const { entryPoint, via, ...probe } = inner;
    return { ...(entryPoint !== undefined ? { entryPoint } : {}), ...(via !== undefined ? { via } : {}), ...item, probe };
}

/** An address as Playwright writes it, on the machine itself: its path, or undefined when it names another host. */
function ownPath(url: unknown): string | undefined {
    if (typeof url !== 'string') return undefined;
    if (/^\/(?!\/)/.test(url)) return url;
    const m = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(\/.*)?$/i.exec(url);
    return m ? (m[1] ?? '/') : undefined;
}

/**
 * The steps of a browser probe written the way Playwright's own API is: a pause (`{"waitFor": 3000}`) and the page's
 * address beside the steps (`"url"`). A pause means nothing in the replay, which waits for selectors, so it goes; the
 * address is the first `goto`. Refusing them lost a plan whose three probes were right, three submissions in a row.
 * A pause that is the only thing between an action and a screenshot stays, and is refused: without it the picture is
 * taken at once, before what the action set off is drawn.
 */
function playableSteps(spec: any): { steps: unknown; usesUrl: boolean } {
    if (!Array.isArray(spec.steps)) return { steps: spec.steps, usesUrl: false };
    const isPause = (s: any) => !!s && typeof s === 'object' && Object.keys(s).length === 1 && (typeof s.waitFor === 'number' || /^\d+$/.test(s.waitFor ?? ''));
    const readsPage = (s: any) => !!s && typeof s === 'object' && ('waitFor' in s || 'expectText' in s || 'getAttribute' in s);
    const steps = spec.steps.filter((s: any, i: number) => {
        if (!isPause(s)) return true;
        const next = spec.steps.slice(i + 1).find((n: any) => !isPause(n));
        const before = spec.steps.slice(0, i).findLast((b: any) => !isPause(b));
        return next?.screenshot !== undefined && !readsPage(before);
        // As a number it is no selector, in either spelling, so the schema refuses it.
    }).map((s: any) => (isPause(s) ? { waitFor: Number(s.waitFor) } : s));
    const path = ownPath(spec.url);
    if (path === undefined) return { steps, usesUrl: false };
    return { steps: steps.some((s: any) => typeof s?.goto === 'string') ? steps : [{ goto: path }, ...steps], usesUrl: true };
}

/**
 * A probe's spec with what the planner left out where there is only one thing it can mean: no time limit or window size
 * takes the one its own prompt shows, and an expectText that is only the text reads the element that shows it (never the
 * whole page: only its first 512 characters are compared; a text with the selectors' own `>>` is refused). A text main does not show is still caught when the plan is
 * rehearsed. A real PR lost its three probes to these two, three times over.
 */
function withPlainDefaults(spec: any): any {
    if (!spec || typeof spec !== 'object' || !['http', 'sql', 'browser'].includes(spec.kind)) return spec;
    const timed = { ...spec, timeoutMs: spec.timeoutMs ?? (spec.kind === 'browser' ? 60_000 : 30_000) };
    if (spec.kind !== 'browser') return timed;
    const written = playableSteps(spec);
    const steps = Array.isArray(written.steps) ? written.steps.map((s: any) => (typeof s?.expectText === 'string' && /^(?!.*>>)[^\r\n]{1,500}$/.test(s.expectText) ? { ...s, expectText: [`:text(${JSON.stringify(s.expectText)})`, s.expectText] } : s)) : written.steps;
    const { url: _url, ...rest } = timed;
    return { ...(written.usesUrl ? rest : timed), viewport: spec.viewport ?? { width: 1280, height: 720 }, steps };
}

/**
 * The plan the agent submitted, checked: each probe against ProbeSchema and
 * the rule that a shell probe cannot decide; each test against
 * PlannedTestSchema, a mapped entry point and a unique id. A probe whose entry
 * point is not one of the diff stays, labelled `unmapped` (coverage is the
 * observer's log, S-32), and is reported in `unlabelled`.
 */
export function checkPlanSubmission(raw: unknown, scope: PlanScope): CheckedPlan {
    const out: any = raw && typeof raw === 'object' ? raw : {};
    const probes: PlannedProbe[] = [];
    const rejected: { reason: string }[] = [];
    const unlabelled: string[] = [];
    const ids = new Set<string>();
    const items: any[] = Array.isArray(out.probes) ? out.probes : [];
    if (items.length > RUN_PLAN_LIMITS.maxProbes) rejected.push({ reason: `probes: only the first ${RUN_PLAN_LIMITS.maxProbes} are kept` });
    for (const raw of items.slice(0, RUN_PLAN_LIMITS.maxProbes)) {
        const item = withInnerLabels(raw);
        // A probe written flat in the item ({entryPoint, id, spec, ...}) is the same probe.
        const { entryPoint: _ep, via: _via, assertions: rawAssertions, given: writtenGiven, ...flat } = item ?? {};
        const rawProbe = { ...(item?.probe ?? flat) };
        const { given: rawGiven, spec: namedSpec } = withSnakeCaptures(writtenGiven, rawProbe.spec);
        if (rawProbe.spec !== undefined) rawProbe.spec = namedSpec;
        rawProbe.spec = withPlainDefaults(rawProbe.spec);
        // `expected` is the agent's prediction in words; a structured one is kept as its JSON text.
        if (rawProbe.expected !== undefined && typeof rawProbe.expected !== 'string') rawProbe.expected = JSON.stringify(rawProbe.expected);
        // An HTTP probe compares its floor whatever it lists (status, the JSON body, an HTML page's text and markup:
        // gate/probe-fields.ts): a word outside the closed list ("body", "html") adds nothing, and refusing the probe
        // for it cost demo-remix#2 its only probe. Other kinds keep the refusal.
        if (rawProbe.spec?.kind === 'http' && Array.isArray(rawProbe.compare)) {
            const known = rawProbe.compare.filter((c: unknown) => CompareFieldSchema.safeParse(c).success);
            rawProbe.compare = known.length ? known : ['status'];
        }
        // The prompt says "the probe's role": a role written on the probe rather than in its HTTP spec is the same role
        // (a mirror PR's planner lost its only probes to "Unrecognized key: role" twice).
        if (typeof rawProbe.role === 'string' && rawProbe.spec?.kind === 'http' && rawProbe.spec.role === undefined) {
            rawProbe.spec = { ...rawProbe.spec, role: rawProbe.role };
            delete rawProbe.role;
        }
        const parsed = ProbeSchema.safeParse({ ...rawProbe, origin: 'agent' });
        if (!parsed.success) {
            const id = ProbeSchema.shape.id.safeParse(rawProbe.id);
            rejected.push({ reason: `${id.success ? `probe ${id.data}: ` : ''}${probeIssues(parsed.error)}` });
            continue;
        }
        const asserted = ProbeAssertionsSchema.optional().safeParse(rawAssertions);
        if (!asserted.success || (asserted.data && parsed.data.spec.kind !== 'http')) {
            rejected.push({ reason: `probe ${parsed.data.id}: assertions must be closed HTTP expectations with status 100–599 and optional nonempty bodyIncludes (at most 2000 characters)` });
            continue;
        }
        const spec = parsed.data.spec;
        if (spec.kind === 'http' && spec.body) {
            const types = Object.entries(spec.headers ?? {}).filter(([key]) => key.toLowerCase() === 'content-type');
            if (types.length !== 1 || !types[0][1].trim()) {
                rejected.push({ reason: `probe ${parsed.data.id}: a nonempty HTTP body requires one explicit nonempty Content-Type header` });
                continue;
            }
        }
        if (!decidesVerdict(parsed.data.spec)) {
            rejected.push({ reason: `probe ${parsed.data.id}: shell is internal evidence and cannot decide` });
            continue;
        }
        if (ids.has(parsed.data.id)) {
            rejected.push({ reason: `probe ${parsed.data.id}: duplicate id` });
            continue;
        }
        if (scope.holdsAppSecret && spec.kind === 'browser') {
            rejected.push({ reason: `probe ${parsed.data.id}: ${NO_BROWSER_WITH_APP_SECRET}; plan an http probe, or put the file in cannotProve with that reason` });
            continue;
        }
        const browserProblem = browserProbeProblem(parsed.data);
        if (browserProblem) {
            rejected.push({ reason: `probe ${parsed.data.id}: ${browserProblem}` });
            continue;
        }
        if (spec.kind === 'browser' && spec.target && scope.httpTargets && !scope.httpTargets.some((t) => t.service === spec.target!.service && t.port === spec.target!.port)) {
            rejected.push({ reason: `probe ${parsed.data.id}: browser target ${spec.target.service}:${spec.target.port} is not one of the http targets (${scope.httpTargets.map((t) => `${t.service}:${t.port}`).join(', ') || 'none'}); use one of them, or none for the first` });
            continue;
        }
        let given: Given | undefined;
        if (rawGiven !== undefined && !(Array.isArray(rawGiven) && rawGiven.length === 0)) {
            const g = GivenSchema.safeParse(rawGiven);
            const problem = g.success ? givenProblem(g.data, parsed.data) : `given.${g.error.issues[0]?.path.join('.') ?? ''}: ${g.error.issues[0]?.message ?? 'invalid'}`;
            if (problem) {
                rejected.push({ reason: `probe ${parsed.data.id}: ${problem}` });
                continue;
            }
            given = g.data;
        }
        const unfilled = [spec.kind === 'http' ? unfilledPathProblem(spec.path) : undefined, ...(given ?? []).map((g, i) => { const problem = unfilledPathProblem(g.path); return problem && `given[${i}]: ${problem}`; })].find(Boolean);
        if (unfilled) {
            rejected.push({ reason: `probe ${parsed.data.id}: ${unfilled}` });
            continue;
        }
        if (spec.kind === 'http') {
            const candidates = typeof item.via === 'string' && scope.unmappedFiles.includes(item.via) ? scope.reach?.[item.via] : undefined;
            // A probe that reads what a given request wrote tests the route of the write too.
            const sent = [spec, ...(given ?? [])];
            if (candidates?.some((c) => c.calls === 'yes') && !candidates.some((c) => c.calls !== 'no' && sent.some((r) => requestReaches(c, r.method, r.path)))) {
                const yes = candidates
                    .filter((c) => c.calls === 'yes')
                    .slice(0, 5)
                    .map((c) => (c.urlPath ? `${c.route} (${c.urlPath})` : c.route));
                rejected.push({ reason: `probe ${parsed.data.id}: ${spec.method} ${spec.path} does not call the changed function of ${item.via}; test it through a route that does: ${yes.join(', ')}` });
                continue;
            }
            const status = asserted.data?.status;
            if ((status === 401 || status === 403) && scope.changedPaths && !diffTouchesAuthentication(scope.changedPaths, scope.diff ?? '')) {
                rejected.push({ reason: `probe ${parsed.data.id}: expects ${status}, a refusal before the handler; send the credential the route expects (see the environment notes) and expect the handler's answer` });
                continue;
            }
        }
        // The test user's login is the recipe's, added by the worker on each side. A credential the model wrote would go through
        // the plan, the report and the prompt, so the probe is refused (and the reason never repeats it).
        if (spec.kind === 'browser' && spec.login !== undefined) {
            rejected.push({ reason: `probe ${parsed.data.id}: a browser probe cannot carry a login; the login is the environment's test user, declared in the recipe, and the worker signs the probe in on both sides` });
            continue;
        }
        const declared = scope.roles ?? [];
        const roleNamed = [spec.kind === 'http' ? spec.role : undefined, ...(given ?? []).map((g) => g.role)].find((r) => r !== undefined && !declared.includes(r));
        if (roleNamed !== undefined) {
            rejected.push({ reason: `probe ${parsed.data.id}: role "${roleNamed}" is not declared in the recipe${declared.length ? ` (declared: ${declared.join(', ')})` : ' (it declares none)'}; use one of the roles you were told, or none` });
            continue;
        }
        // A browser starts signed in only from a test account's session: a header role sets a header, which a page's own requests never carry.
        const sessions = scope.sessionRoles ?? [];
        if (spec.kind === 'browser' && spec.role !== undefined && !sessions.includes(spec.role)) {
            rejected.push({ reason: `probe ${parsed.data.id}: role "${spec.role}" is not a test account a browser can sign in as${sessions.length ? ` (accounts: ${sessions.join(', ')})` : ' (the environment has none)'}; use one of those, or none` });
            continue;
        }
        ids.add(parsed.data.id);
        const checkedProbe = { probe: parsed.data, ...(asserted.data ? { assertions: asserted.data } : {}), ...(given ? { given } : {}) };
        const route = routeWithoutQuery(item.entryPoint);
        if (scope.mapped.includes(route)) {
            probes.push({ ...checkedProbe, entryPoint: route });
        } else if (typeof item.via === 'string' && scope.unmappedFiles.includes(item.via) && typeof route === 'string' && ROUTE.test(route)) {
            probes.push({ ...checkedProbe, entryPoint: route, via: item.via });
        } else {
            probes.push({ ...checkedProbe, entryPoint: 'unmapped' });
            unlabelled.push(parsed.data.id);
        }
    }
    const tests: PlannedTest[] = [];
    // A repository test is a command: on such a machine none runs, so none is kept and none is a problem to fix.
    for (const item of (Array.isArray(out.tests) && !scope.holdsAppSecret ? out.tests : []).slice(0, RUN_PLAN_LIMITS.maxTests)) {
        const parsed = PlannedTestSchema.safeParse(item);
        if (!parsed.success) {
            rejected.push({ reason: `test: ${parsed.error.issues[0]?.message ?? 'invalid test'}` });
            continue;
        }
        if (!scope.mapped.includes(parsed.data.entryPoint)) {
            rejected.push({ reason: `test ${parsed.data.id}: entry point is not one of the diff` });
            continue;
        }
        if (tests.some((t) => t.id === parsed.data.id)) {
            rejected.push({ reason: `test ${parsed.data.id}: duplicate id` });
            continue;
        }
        tests.push(parsed.data);
    }
    const claims: AgentClaim[] = (Array.isArray(out.claims) ? out.claims : [])
        .filter((c: any) => typeof c?.text === 'string')
        .slice(0, 50)
        .map((c: any) => ({ text: c.text.slice(0, 2_000), probeId: typeof c.probeId === 'string' ? c.probeId : undefined }));
    const declined = cannotProveLines(out.cannotProve);
    const cannotProve = declined.slice(0, MAX_CANNOT_PROVE);
    const missing = [
        ...scope.mapped.filter((e) => !probes.some((p) => p.entryPoint === e) && !declined.some((c) => lineCovers(c, e))),
        ...scope.unmappedFiles.filter((f) => !probes.some((p) => p.via === f) && !declined.some((c) => lineCovers(c, f))),
    ];
    const unexplained = declined.map(namedWithoutReason).filter((n): n is string => n !== undefined);
    return { probes, tests, claims, cannotProve, rejected, unlabelled, missing, ...(unexplained.length ? { unexplained } : {}), unreachable: unreachableTargetsOf(out.unreachableTargets ?? out.unreachable, scope), declinedCauses: declinedCausesOf(out.cannotProveCauses ?? out.allDeclinedCauses ?? out.declinedCauses, scope), ...changeIntentOf(out.intent ?? out.changeIntent) };
}

/**
 * A browser probe that cannot show anything (ADR-071): it must load a page
 * first and look at it (a screenshot, or a text or attribute it reads);
 * steps that only click compare nothing but pass or fail.
 */
function browserProbeProblem(p: Probe): string | undefined {
    if (p.spec.kind !== 'browser') return undefined;
    const steps = p.spec.steps;
    for (const step of steps) {
        const selector = 'click' in step ? step.click : 'fill' in step ? step.fill[0] : 'select' in step ? step.select[0] : 'waitFor' in step ? step.waitFor : 'expectText' in step ? step.expectText[0] : 'getAttribute' in step ? step.getAttribute[0] : undefined;
        if (selector !== undefined && browserSelectorProblem(selector)) return 'browser replay requires stable CSS selectors, not session refs or selector engines';
    }
    if (!('goto' in steps[0])) return 'a browser probe starts with goto';
    if (!steps.some((s) => 'screenshot' in s || 'expectText' in s || 'getAttribute' in s)) return 'a browser probe looks at the page: add a screenshot, expectText or getAttribute step';
    return undefined;
}

const FOLDER_HINT = 'One cannotProve line may name a folder for every changed file below it that shares the reason: "apps/reports/: the environment does not serve it"; a file a request reaches still gets a probe';

/** What the agent must fix before its plan is accepted; empty when it may stand. */
export function planProblems(plan: CheckedPlan): string[] {
    return [
        ...plan.rejected.map((r) => r.reason),
        ...plan.unlabelled.map(
            (id) => `probe ${id}: its entryPoint is not one of the diff; name one of entryPoints, or a route ("GET /path") with "via" set to one of unmappedFiles`,
        ),
        ...plan.missing.map((m) => `${m}: no probe tests it and it is not in cannotProve`),
        ...(plan.missing.length > 5 ? [FOLDER_HINT] : []),
        ...(plan.unexplained?.length
            ? [`cannotProve gives no reason for ${plan.unexplained.slice(0, 5).join(', ')}${plan.unexplained.length > 5 ? ` and ${plan.unexplained.length - 5} more` : ''}: the developer reads that line, so say in a few words why no probe reaches it. ${FOLDER_HINT}`]
            : []),
    ];
}

const Usage = z.object({ measurement: z.enum(['partial', 'unknown']).optional(), inputTokens: z.number().int().min(0), outputTokens: z.number().int().min(0) });

export const PlanObservationSchema = z.strictObject({
    command: z.string().min(1).max(4_096),
    exitCode: z.number().int(),
    stdout: z.string().max(RUN_PLAN_LIMITS.stdoutChars),
    stderr: z.string().max(RUN_PLAN_LIMITS.stderrChars).optional(),
});
export type PlanObservation = z.infer<typeof PlanObservationSchema>;

/**
 * What base answered to one probe of a submitted plan, sent once before the
 * replay (the reconnaissance round): status, media type and the start of the
 * body, cleaned, plus the doubts Kody read from them. Never a status to copy
 * into the plan: the worker keeps the status first predicted for each id.
 */
export const ReconAnswerSchema = z.strictObject({
    probeId: z.string().min(1).max(128),
    request: z.string().min(1).max(1_100),
    status: z.number().int().optional(),
    contentType: z.string().max(200).optional(),
    bodyStart: z.string().max(RUN_PLAN_LIMITS.reconBodyChars).optional(),
    /** Two GETs answered bodies that compare different (an HTML page's text or markup, any other body's digest): the compare cannot show a change. */
    varies: z.boolean().optional(),
    /** The probe's assertions.bodyIncludes is in base's whole body. */
    bodyIncludesOnBase: z.boolean().optional(),
    error: z.string().max(200).optional(),
    doubts: z.array(z.string().min(1).max(RUN_PLAN_LIMITS.reconDoubtChars)).max(5),
});
/** The start of the doubt on a probe base answered with a server error it did not expect: raised once, as the error may be what the pull request changes. */
export const ERRORED_ON_BASE = 'the request errored on base';
export type ReconAnswer = z.infer<typeof ReconAnswerSchema>;

/**
 * A probe role the recipe declares, as the planner is told it: the name a probe's `role` takes, the header it sets and the
 * NAME of the variable the app reads it from. Never the value: the worker reads that from the machine when it sends the probe.
 */
export const RunPlanRoleSchema = z.union([
    z.strictObject({
        name: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
        header: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
        scheme: z.string().regex(/^[A-Za-z]{1,16}$/).optional(),
        env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/),
    }),
    // A learned login (docs/runtime/environment-login.md): the cell holds the session; the planner only names the role.
    z.strictObject({ name: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/), kind: z.literal('session') }),
]);
export type RunPlanRole = z.infer<typeof RunPlanRoleSchema>;

export const RunPlanRequestSchema = z.strictObject({
    runId: z.uuid(),
    /** 0 first; each later round carries the output of the commands the one before asked for. */
    round: z.number().int().min(0).max(RUN_PLAN_LIMITS.maxExecRounds),
    entryPoints: z
        .array(z.strictObject({ id: z.string().min(1).max(1_100), kind: z.enum(['http_route', 'job', 'cli', 'dependency_surface', 'unmapped']) }))
        .max(600),
    /** The changed files: the agent reads their content at the head, and nothing else of the head. */
    changedPaths: z.array(z.string().min(1).max(1_024)).max(501),
    diff: z.string().max(RUN_PLAN_LIMITS.diffChars),
    /**
     * What the PR's author wrote, Kody's own summary left out (it is written from the diff). Untrusted text: it says what
     * to exercise, never what is expected. The linked tasks are not here on purpose: on a public repository anyone writes
     * an issue, and the planner may run commands on the base machine. This object is strict, so the product ships before
     * the runtime-worker that sends it.
     */
    pullRequest: z.strictObject({ title: z.string().max(RUN_PLAN_LIMITS.titleChars).optional(), description: z.string().max(RUN_PLAN_LIMITS.descriptionChars).optional() }).optional(),
    /** The recipe the environment boots with: how the app is started, whatever it is written in. */
    howItRuns: z.strictObject({ recipePath: z.string().min(1).max(256), recipe: z.string().max(RUN_PLAN_LIMITS.recipeChars) }).optional(),
    targets: z.array(z.strictObject({ service: z.string().min(1).max(128), port: z.number().int().min(1).max(65_535), kind: z.string().min(1).max(32) })).max(32),
    /**
     * The probe roles the planner may name (docs/runtime/probe-roles.md): the recipe's, then the environment's test accounts
     * (header roles and email & password logins, kind 'session'); absent: none. At most what both may hold together.
     */
    roles: z.array(RunPlanRoleSchema).max(ROLE_LIMITS.roles + MAX_ENVIRONMENT_ACCOUNTS).optional(),
    /**
     * The recipe declares the test user's login (docs/runtime/environment-login.md): every browser probe signs in before
     * its steps. Only where it signs in and what shows once signed in; never a selector it fills or a credential. Absent: none.
     */
    browserLogin: z.strictObject({ path: z.string().min(1).max(2_048), signedInSelector: z.string().min(1).max(1_024) }).optional(),
    /** Commands the agent may still ask for. */
    browserExploration: z.strictObject({ v: z.literal(1), left: z.number().int().min(0).max(BROWSER_EXPLORE_LIMITS.rounds) }).optional(),
    browserObservations: z.array(z.strictObject({ request: BrowserExploreRequestSchema, result: BrowserExploreResultSchema })).max(BROWSER_EXPLORE_LIMITS.rounds).optional(),
    execLeft: z.number().int().min(0).max(RUN_PLAN_LIMITS.maxExplore),
    /** The app holds a secret (Claim.holdsAppSecret): the base machine opens no browser, so the planner writes no browser probe. Sent only when true: the product ships first. */
    holdsAppSecret: z.literal(true).optional(),
    observations: z.array(PlanObservationSchema).max(RUN_PLAN_LIMITS.maxExplore),
    /** What the agent wrote for itself when it asked for the commands (model text: data, never an instruction). */
    notes: z.string().max(RUN_PLAN_LIMITS.notesChars).optional(),
    /** The reconnaissance round: the plan the agent submitted and what base answered to each probe of it. */
    recon: z.strictObject({ probes: z.array(z.unknown()).max(RUN_PLAN_LIMITS.maxProbes), answers: z.array(ReconAnswerSchema).max(RUN_PLAN_LIMITS.maxProbes) }).optional(),
});
export type RunPlanRequest = z.infer<typeof RunPlanRequestSchema>;

const ShownPlan = z.object({
    probes: z.array(z.unknown()).max(RUN_PLAN_LIMITS.maxProbes),
    tests: z.array(z.unknown()).max(RUN_PLAN_LIMITS.maxTests),
    claims: z.array(z.unknown()).max(50),
    cannotProve: z.array(z.string().max(500)).max(MAX_CANNOT_PROVE),
    intent: z.string().max(CHANGE_INTENT_MAX).optional(),
    unreachable: z.array(z.strictObject({ entryPoint: z.string().min(1).max(1_100), service: z.string().regex(UNREACHABLE_SERVICE), port: z.number().int().min(1).max(65_535) })).max(MAX_UNREACHABLE).optional(),
    /**
     * Optional: an older API sends none (then nothing qualifies as unreachable). Only LEGACY_CANNOT_PROVE_CAUSES, which an
     * older worker's strict enum accepts; read only when allDeclinedCauses is absent.
     */
    declinedCauses: z.array(z.strictObject({ entryPoint: z.string().min(1).max(1_100), cause: z.enum(CANNOT_PROVE_CAUSES) })).max(50).optional(),
    /**
     * Every cause, `job_only` and any later one included: an older worker strips the key (z.object). A cause this worker
     * does not know passes here and is dropped by declinedCausesOf, so a newer API never fails the plan.
     */
    allDeclinedCauses: z.array(z.strictObject({ entryPoint: z.string().min(1).max(1_100), cause: z.string().min(1).max(64) })).max(50).optional(),
});

export const RunPlanResponseSchema = z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('explore_browser'), request: BrowserExploreRequestSchema, notes: z.string().max(RUN_PLAN_LIMITS.notesChars).optional(), usage: Usage, steps: z.number().int().min(0) }),
    /** Run these on the base machine and call again with their output. */
    z.object({
        status: z.literal('explore'),
        commands: z.array(z.string().min(1).max(4_096)).min(1).max(RUN_PLAN_LIMITS.maxExplore),
        notes: z.string().max(RUN_PLAN_LIMITS.notesChars).optional(),
        usage: Usage,
        steps: z.number().int().min(0),
    }),
    /** The plan the checks accepted, or the last one the agent submitted when it ran out of fixes (`rejected` says what stands). */
    z.object({
        status: z.literal('planned'),
        plan: ShownPlan,
        /** The entry candidates the planner was shown per unmapped file (route and whether it calls the changed function), at most RUN_PLAN_LIMITS.shownCandidates each. */
        candidates: z.record(z.string().max(1_024), z.array(z.strictObject({ route: z.string().max(300), calls: z.enum(['yes', 'no', 'unknown']) })).max(RUN_PLAN_LIMITS.shownCandidates)).optional(),
        rejected: z.array(z.string().max(500)).max(50),
        usage: Usage,
        steps: z.number().int().min(0),
    }),
    /** The agent submitted no plan: never "nothing to test", the worker records why. */
    z.object({
        status: z.literal('no_plan'),
        reason: z.string().min(1).max(500),
        rejected: z.array(z.string().max(500)).max(50),
        usage: Usage,
        steps: z.number().int().min(0),
    }),
]);
export type RunPlanResponse = z.infer<typeof RunPlanResponseSchema>;
