import { nulJoinedDigest, uuidV5From } from '@libs/runtime/contracts/derive-id';
import type { ConfiguredLogins, ConfiguredRoles } from '@libs/runtime/contracts/environment-bindings';
import { type Claim, type EnvError, type EnvironmentRuntime, isEnvError } from '@libs/runtime/environment';
import type { Probe } from '@libs/runtime/probe';
import { parseRecipe, type RecipeLogin, type RecipeRole } from '@libs/runtime/protocol/recipe';

import { isSecurityViolation } from './security-violation';

/** The exec step of one login field, derived from the round's step id: a uuid the hub takes (z.uuid()), one per field, and the same when the step is re-run. */
function loginStepId(stepId: string, field: 'email' | 'password'): string {
    return uuidV5From(nulJoinedDigest(['kody-runtime/login-step', stepId, field]));
}

/** The step id of a read asked again after `lost` tries with no answer. */
function retryStepId(stepId: string, lost: number): string {
    return uuidV5From(nulJoinedDigest(['kody-runtime/credential-retry', stepId, String(lost)]));
}

// Probe roles (docs/runtime/probe-roles.md): the credential a route needs,
// declared in the recipe by header, service and variable NAME. The worker reads
// the value from the running service on the claim the probe goes to, writes it
// into a copy of the probe as the header, and sends that copy: the cell never
// receives `role`. The value is never persisted, logged, put in a report, sent
// to the model or kept in evidence: the Run keeps the values only to redact
// every form of them from what comes back. They are not canaries: a canary
// halts the Run when it shows up, a role value in an answer is only masked.

/** One `printenv` of a variable of a service: short, it reads no file and starts no process of the app. */
export const ROLE_EXEC_TIMEOUT_MS = 10_000;

/**
 * The shortest value a role may have. The value is masked wherever it shows up in an answer, keys included: a short one
 * ("admin", "e2e") would also be masked inside ordinary text and field names, and the gate would compare damaged
 * answers. A credential that short is no credential anyway.
 */
export const ROLE_VALUE_MIN_CHARS = 8;

const LOGIN_NOT_THE_PROBES = "a probe cannot carry a login: the login is the environment's test user, declared in the recipe, and the worker adds it";

export type RolePrepared =
    /** The probe to send: no `role`, the header set (or the probe itself when it names no role). */
    | { probe: Probe }
    /** The role could not be resolved: the probe is not sent. `failure` names the role and the reason, never the value. */
    | { failure: string; /** The role's login session could not open: the Run withholds the role on both sides (never the PR's data). */ withheld?: true; /** What stopped it says nothing about the account, and the Run signs in again before the replay (precheckLogins). */ retried?: true }
    /** The machine or the link failed: the round ends as that error. */
    | { error: EnvError };

/** The sign-in step that failed, as a person counts it: the cell numbers the script's steps from 0, the account screen and this text from 1. */
const atStep = (step: number | undefined): string => (step !== undefined ? ` at step ${step + 1}` : '');

type CredentialRead = { value: string } | { failure: string } | { error: EnvError };

/** Why what printenv answered is no credential to send, or undefined. */
function unusable(stdout: string, exitCode: number, value: string): string | undefined {
    // The cell masks what looks like a secret in an exec result: a masked value is not the credential.
    if (stdout.includes('[redacted:')) return 'could not be read: the cell masked the value, so it cannot be sent';
    if (exitCode !== 0) return `is not set in that service (printenv exited ${exitCode})`;
    if (!value.trim()) return 'is empty in that service';
    if (/[\r\n]/.test(value)) return 'is not one line';
    if (value.length < ROLE_VALUE_MIN_CHARS) return `is shorter than ${ROLE_VALUE_MIN_CHARS} characters: too short to mask in an answer without damaging it`;
    return undefined;
}

const forms = (value: string): string[] => {
    const b64 = Buffer.from(value).toString('base64');
    return [value, b64, b64.replace(/=+$/, ''), Buffer.from(value).toString('base64url')];
};

/** Why an account's session did not open. `at`: the database's time before it was tried. */
export interface SessionFailure {
    code: string;
    step?: number;
    at?: Date;
}

/** The role values of one Run, and the one place that reads them. */
export class RunRoles {
    private readonly cache = new Map<string, string>();
    /** What a machine answered instead of a usable value, and how often it did not answer, by claim and variable. */
    private readonly refused = new Map<string, string>();
    private readonly unanswered = new Map<string, number>();
    private readonly values = new Set<string>();
    private readonly envOf = new Map<string, string>();

    private readonly cellRoles: Set<string>;
    readonly roles: Record<string, RecipeRole>;
    /** Accounts of the environment that cannot reach this Run's machines (withholdUndelivered). */
    private readonly undelivered = new Set<string>();
    private readonly login: RecipeLogin | undefined;
    /** Learned-login roles (kind 'session'): the cell holds the session, the worker holds no value and no header. */
    private readonly sessionRoles: Set<string>;
    /** Role names defined both as a configured login and as a recipe or header role: the login won. */
    readonly loginOverrides: string[];
    private readonly sessionFailures = new Map<string, SessionFailure>();
    constructor(yaml: Record<string, RecipeRole>, configured: ConfiguredRoles = {}, login?: RecipeLogin, logins: ConfiguredLogins = {}) {
        this.login = login;
        // A role name in both the environment's configured logins and the recipe's `roles:` (or the configured header roles) is a
        // conflict: the configured login wins, explicitly. The other definition is dropped for this Run, so a probe of the role signs
        // in through the cell's session and never through the recipe's printenv path (`loginOverrides` lists the names, for the log).
        this.sessionRoles = new Set(Object.keys(logins));
        this.loginOverrides = Object.keys(logins).filter((n) => Object.hasOwn(yaml, n) || Object.hasOwn(configured, n));
        // A literal email is known from the start: it is masked like any value read from a service.
        if (login && 'value' in login.email && login.email.value.length >= ROLE_VALUE_MIN_CHARS) {
            this.values.add(login.email.value);
            this.envOf.set(login.email.value, 'E2E_EMAIL');
        }
        this.cellRoles = new Set(Object.keys(configured).filter((n) => !this.sessionRoles.has(n)));
        this.roles = Object.fromEntries(Object.entries(yaml).filter(([n]) => !this.sessionRoles.has(n)));
        for (const [name, { service, header, scheme }] of Object.entries(configured).filter(([n]) => !this.sessionRoles.has(n))) {
            this.roles[name] = { service, header, ...(scheme ? { scheme } : {}), env: 'CELL_MANAGED' };
        }
    }

    /**
     * Withholds the environment's accounts a claim's machine cannot receive (Claim.capabilities), on both sides: the planner is
     * not told of them, so it signs up or signs in another way, and a probe that names one anyway is not sent. Returns every
     * account withheld so far, sorted.
     */
    withholdUndelivered(claim: Pick<Claim, 'capabilities'>): string[] {
        if (claim.capabilities?.environmentBindings !== 'v1')
            for (const name of [...this.cellRoles]) {
                this.cellRoles.delete(name);
                delete this.roles[name];
                this.undelivered.add(name);
            }
        if (claim.capabilities?.loginSessions !== 'v1')
            for (const name of [...this.sessionRoles]) {
                this.sessionRoles.delete(name);
                this.undelivered.add(name);
            }
        return [...this.undelivered].sort();
    }

    /** The roles the planner may name that the cell signs in (no header, no env). */
    sessionRoleNames(): string[] {
        return [...this.sessionRoles];
    }

    /** Whether the cell holds this account's credential and gives it to the app: a sign-in, or a header set on the request. */
    heldByCell(role: string): boolean {
        return this.sessionRoles.has(role) || this.cellRoles.has(role);
    }

    private readonly startedHere = new Set<string>();
    private readonly inUse = new Set<string>();

    /** This process started the claim's machine, so it knows every account used on it. */
    noteStartedHere(claimId: string): void {
        this.startedHere.add(claimId);
    }

    /** An account the cell holds is about to be used on the claim. A machine.reset does not undo it: a reset of the data alone keeps the app. */
    noteInUse(claimId: string): void {
        this.inUse.add(claimId);
    }

    /** Whether the app on the claim may have read an account's credential: one was used, or a Run that resumed cannot know. */
    mayBeInUse(claimId: string): boolean {
        return this.sessionRoles.size + this.cellRoles.size > 0 && (this.inUse.has(claimId) || !this.startedHere.has(claimId));
    }

    private sessionOpener?: (env: Pick<EnvironmentRuntime, 'openSession'>, claimId: string, role: string, stepId: string) => Promise<{ ok: true } | ({ ok: false } & SessionFailure)>;
    private readonly openedSessions = new Set<string>();

    /** How a login role's session opens on a claim (the stored script; login-sessions.ts). */
    attachSessions(opener: NonNullable<RunRoles['sessionOpener']>): void {
        this.sessionOpener = opener;
    }

    /** machine.reset drops a claim's sessions in the cell: the next probe of a login role opens it again. */
    invalidateSessions(claimId: string): void {
        for (const k of [...this.openedSessions]) if (k.startsWith(`${claimId}\0`)) this.openedSessions.delete(k);
    }

    /** Opens the role's session on the claim unless it is open; a failure withholds the role (both sides, as the caller decides). */
    async ensureSession(env: Pick<EnvironmentRuntime, 'openSession'>, claimId: string, role: string, stepId: string): Promise<{ ok: true } | ({ ok: false } & SessionFailure)> {
        const key = `${claimId}\0${role}`;
        if (this.openedSessions.has(key)) return { ok: true };
        this.noteInUse(claimId);
        const r = this.sessionOpener ? await this.sessionOpener(env, claimId, role, stepId) : { ok: false as const, code: 'unavailable' };
        if (r.ok) this.openedSessions.add(key);
        return r;
    }

    /** A login role whose session did not open on a side: withheld on both sides, with the closed code and the step. */
    withholdSession(role: string, failure: SessionFailure): void {
        this.sessionFailures.set(role, failure);
    }

    /** The role signed in on both claims (the precheck, after learning): a withhold recorded before its script existed no longer holds. */
    liftSession(role: string): void {
        this.sessionFailures.delete(role);
    }

    private readonly triedLogins = new Set<string>();

    /** The planner's rehearsal tried this account's login in this Run, whatever came of it. */
    noteLoginTried(role: string): void {
        this.triedLogins.add(role);
    }

    loginTried(role: string): boolean {
        return this.triedLogins.has(role);
    }

    private learnsNoLogin = false;
    /** This Run cannot learn a login on its machine: an account with no script stays without one. */
    noteNoLearning(): void {
        this.learnsNoLogin = true;
    }

    /** The Run may still learn how this account signs in, once the plan names it. */
    stillLearned(role: string): boolean {
        return !this.learnsNoLogin && !this.loginTried(role);
    }

    /** Whether the Run tries this sign-in again before the replay. `unavailable` is mostly an account with no script yet. */
    private retriedOf(role: string, code: string): { retried?: true } {
        return code === 'timeout' || code === 'runner_failed' || (code === 'unavailable' && this.stillLearned(role)) ? { retried: true } : {};
    }

    sessionFailureOf(role: string): SessionFailure | undefined {
        return this.sessionFailures.get(role);
    }

    /** What the planner is told of the recipe's login: where it signs in and what shows once signed in. Undefined: none declared. */
    loginForPlanner(): { path: string; signedInSelector: string } | undefined {
        return this.login ? { path: this.login.path, signedInSelector: this.login.signedInSelector } : undefined;
    }

    /** Every string of `value`, deeply, with every form of every role value read so far masked. A value with none is returned as it is. */
    redact<T>(value: T): T {
        if (!this.values.size) return value;
        const needles = [...this.values].flatMap(forms).sort((a, b) => b.length - a.length);
        return this.mask(value, needles) as T;
    }

    /**
     * The refusal for a text the model wrote (a command, a probe, a given request) that holds a role value in any form, or
     * undefined when it holds none. The message names the variable to use and never the value.
     */
    refusal(text: string): string | undefined {
        const hit = [...this.values].find((v) => forms(v).some((f) => f && text.includes(f)));
        if (hit === undefined) return undefined;
        const env = this.envOf.get(hit) ?? 'ENV';
        return `refused, not run: the text holds the value of a probe role credential. Never write a credential value, even one you read in a repository file or an answer; write the header's value as the shell variable $${env} (or set the probe's "role") and the machine fills it.`;
    }

    /** The same for a text (an uploaded artifact). */
    redactText(text: string): string {
        if (!this.values.size) return text;
        return this.maskText(text, [...this.values].flatMap(forms).sort((a, b) => b.length - a.length));
    }

    private maskText(text: string, needles: string[]): string {
        let out = text;
        for (const n of needles) if (n && out.includes(n)) out = out.split(n).join('[redacted:role]');
        return out;
    }

    private mask(value: unknown, needles: string[]): unknown {
        if (typeof value === 'string') return this.maskText(value, needles);
        if (Array.isArray(value)) return value.map((v) => this.mask(v, needles));
        if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [this.maskText(k, needles), this.mask(v, needles)]));
        return value;
    }

    private read(env: Pick<EnvironmentRuntime, 'exec'>, claimId: string, name: string, role: RecipeRole, stepId: string): Promise<CredentialRead> {
        return this.readVariable(env, claimId, name, role, `role "${name}" (${role.header} from ${role.env} of ${role.service})`, stepId);
    }

    /** One variable of the test-user login on a claim; the failure names the field and the variable, never a value. */
    private readLogin(env: Pick<EnvironmentRuntime, 'exec'>, claimId: string, field: 'email' | 'password', source: { service: string; env: string }, stepId: string): Promise<CredentialRead> {
        return this.readVariable(env, claimId, `login:${field}`, source, `login ${field} (${source.env} of ${source.service})`, stepId);
    }

    /**
     * A variable of a service, asked of the machine once: what it answered stands for the Run, a refusal too (the cell masks
     * the same value every time, an unset variable stays unset). Only an answer that never came is asked again, under
     * another step id: the cell acknowledges a step id it has seen and answers nothing, so the hub waited out its timeout
     * on every command of the planner (18 waits of 20 s in one plan).
     */
    private async readVariable(env: Pick<EnvironmentRuntime, 'exec'>, claimId: string, name: string, source: { service: string; env: string }, what: string, stepId: string): Promise<CredentialRead> {
        const key = `${claimId}\0${name}`;
        const cached = this.cache.get(key);
        if (cached !== undefined) return { value: cached };
        const refused = this.refused.get(key);
        if (refused !== undefined) return { failure: refused };
        const lost = this.unanswered.get(key) ?? 0;
        // Counted before the wait: a read of the same variable that starts meanwhile takes the next step id, never this one.
        this.unanswered.set(key, lost + 1);
        const out = await env.exec(claimId, { stepId: lost ? retryStepId(stepId, lost) : stepId, command: `printenv ${source.env}`, service: source.service, timeoutMs: ROLE_EXEC_TIMEOUT_MS });
        if (isSecurityViolation(out)) return { error: out };
        if (isEnvError(out) || out.transport !== 'ok') return { failure: `${what} could not be read: ${isEnvError(out) ? out.code : 'the connection to the machine was lost'}` };
        const value = out.stdout.replace(/\r?\n$/, '');
        const problem = unusable(out.stdout, out.exitCode, value);
        if (problem) {
            this.refused.set(key, `${what} ${problem}`);
            return { failure: `${what} ${problem}` };
        }
        // Known before anything else reads the value, so nothing after this can carry it unmasked.
        this.values.add(value);
        this.envOf.set(value, source.env);
        this.cache.set(key, value);
        return { value };
    }

    /** The test user's email and password on a claim, or why they cannot be read. */
    private async loginOn(env: Pick<EnvironmentRuntime, 'exec'>, claimId: string, stepId: string): Promise<{ email: string; password: string } | { failure: string } | { error: EnvError }> {
        const login = this.login!;
        let email: string;
        if ('value' in login.email) email = login.email.value;
        else {
            const got = await this.readLogin(env, claimId, 'email', login.email, loginStepId(stepId, 'email'));
            if (!('value' in got)) return got;
            email = got.value;
        }
        const pw = await this.readLogin(env, claimId, 'password', login.password, loginStepId(stepId, 'password'));
        if (!('value' in pw)) return pw;
        return { email, password: pw.value };
    }

    /**
     * Reads every role on a claim, whatever fails (a role that cannot be read has no value to mask), so the commands the
     * planner explores with are masked too: the machine's shell fills "$ENV" in them, and the output goes back to the model.
     */
    async prime(env: Pick<EnvironmentRuntime, 'exec'>, claimId: string, stepIdOf: (n: number) => string): Promise<void> {
        const count = Object.keys(this.roles).length;
        for (const [n, [name, role]] of Object.entries(this.roles).entries()) if (!this.cellRoles.has(name)) await this.read(env, claimId, name, role, stepIdOf(n));
        // The test user's values too: a command that echoes them is masked before the model reads it.
        if (this.login) {
            if (!('value' in this.login.email)) await this.readLogin(env, claimId, 'email', this.login.email, loginStepId(stepIdOf(count), 'email'));
            await this.readLogin(env, claimId, 'password', this.login.password, loginStepId(stepIdOf(count), 'password'));
        }
    }

    /**
     * A browser probe with the test-user login of the recipe, read on this claim; a recipe with no login leaves it as it is.
     * The login is the environment's, never the planner's: a probe that carries one is not sent.
     */
    private async prepareBrowser(args: { env: Pick<EnvironmentRuntime, 'exec'>; claimId: string; probe: Probe; stepId: string }): Promise<RolePrepared> {
        const spec = args.probe.spec;
        if (spec.kind !== 'browser') return { probe: args.probe };
        if (spec.login !== undefined) return { failure: LOGIN_NOT_THE_PROBES };
        if (!this.login) return { probe: args.probe };
        const got = await this.loginOn(args.env, args.claimId, args.stepId);
        if ('error' in got || 'failure' in got) return got;
        const { path, emailSelector, passwordSelector, submitSelector, signedInSelector } = this.login;
        return { probe: { ...args.probe, spec: { ...spec, login: { path, emailSelector, passwordSelector, submitSelector, signedInSelector, email: got.email, password: got.password } } } };
    }

    private async prepareSessionRole(args: { env: Pick<EnvironmentRuntime, 'exec'>; claimId: string; probe: Probe; stepId: string }, name: string): Promise<RolePrepared> {
        const failed = this.sessionFailures.get(name);
        if (failed) return { failure: `the login of role "${name}" failed (${failed.code}${atStep(failed.step)}): its probes were not sent on either side`, withheld: true, ...this.retriedOf(name, failed.code) };
        // The cell applies the open session of this role to the request; the worker holds nothing. Each side opens the session on
        // its OWN claim only (after a machine.reset, or for a role first used by a kept check or an intent probe): the other side's
        // round runs beside this one and may be resetting its machine, so opening it from here would sign in against a machine
        // about to be wiped. A failure on either side withholds the role on both for the rest of the Run; the side that failed
        // sends no probe, so no answer signed in on one side meets a signed-out one on the other.
        const env = args.env as Pick<EnvironmentRuntime, 'openSession'>;
        const opened = await this.ensureSession(env, args.claimId, name, args.stepId);
        if ('code' in opened) {
            this.withholdSession(name, opened);
            return { failure: `the login of role "${name}" failed (${opened.code}${atStep(opened.step)}): its probes were not sent`, withheld: true, ...this.retriedOf(name, opened.code) };
        }
        return { probe: args.probe };
    }

    /**
     * The probe as the claim's cell may receive it. `stepId` is the exec's: derived by the caller from the round's, so a
     * resumed workflow reuses it. A probe that names no role is returned as it is.
     */
    async prepare(args: { env: Pick<EnvironmentRuntime, 'exec'>; claimId: string; probe: Probe; stepId: string }): Promise<RolePrepared> {
        const spec = args.probe.spec;
        if ((spec.kind === 'http' || spec.kind === 'browser') && spec.role !== undefined && this.undelivered.has(spec.role))
            return { failure: `the test account "${spec.role}" could not reach the test machines: its probes were not sent on either side`, withheld: true };
        // A browser probe of a login role starts from that role's session in the cell, like an HTTP probe.
        if (spec.kind === 'browser' && spec.role !== undefined && this.sessionRoles.has(spec.role)) return this.prepareSessionRole(args, spec.role);
        if (spec.kind === 'browser') return this.prepareBrowser(args);
        if (spec.kind !== 'http' || spec.role === undefined) return { probe: args.probe };
        const name = spec.role;
        if (this.sessionRoles.has(name)) return this.prepareSessionRole(args, name);
        const role = this.roles[name];
        if (!role) return { failure: `role "${name}" is not declared in the recipe` };
        if (this.cellRoles.has(name)) {
            if (role.service !== spec.target.service) return { failure: `role "${name}" is restricted to service "${role.service}"` };
            // The cell resolves this handle after claim and service authorization.
            this.noteInUse(args.claimId);
            return { probe: args.probe };
        }
        const got = await this.read(args.env, args.claimId, name, role, args.stepId);
        if ('error' in got) return got;
        if ('failure' in got) return got;
        const { role: _role, headers, ...rest } = spec;
        const header = role.scheme ? `${role.scheme} ${got.value}` : got.value;
        const without = Object.fromEntries(Object.entries(headers ?? {}).filter(([k]) => k.toLowerCase() !== role.header.toLowerCase()));
        return { probe: { ...args.probe, spec: { ...rest, headers: { ...without, [role.header]: header } } } };
    }
}

/** The Run's roles, or undefined when the recipe declares none. */
export const runRolesOf = (roles: Record<string, RecipeRole> | undefined, configured?: ConfiguredRoles, login?: RecipeLogin, logins?: ConfiguredLogins): RunRoles | undefined =>
    Object.keys(roles ?? {}).length || Object.keys(configured ?? {}).length || Object.keys(logins ?? {}).length || login ? new RunRoles(roles ?? {}, configured, login, logins) : undefined;

/**
 * The probe as the claim's cell may receive it, whether the Run has roles or not: without them a probe that names one
 * is not sent (the cell never takes `role`).
 */
export async function prepareRole(roles: RunRoles | undefined, args: { env: Pick<EnvironmentRuntime, 'exec'>; claimId: string; probe: Probe; stepId: string }): Promise<RolePrepared> {
    if (roles) return roles.prepare(args);
    const spec = args.probe.spec;
    if (spec.kind === 'browser' && spec.login !== undefined) return { failure: LOGIN_NOT_THE_PROBES };
    return spec.kind === 'http' && spec.role !== undefined ? { failure: `role "${spec.role}" is not declared in the recipe` } : { probe: args.probe };
}

/** The test-user login of a recipe text (the base's, as the Run boots it); none when it has no login or does not parse. */
export function loginOfRecipe(content: string | null | undefined): RecipeLogin | undefined {
    if (!content) return undefined;
    const parsed = parseRecipe(content);
    return parsed.ok ? parsed.recipe.login : undefined;
}

/** The roles of a recipe text (the base's, as the Run boots it); none when it has no roles or does not parse. */
export function rolesOfRecipe(content: string | null | undefined): Record<string, RecipeRole> | undefined {
    if (!content) return undefined;
    const parsed = parseRecipe(content);
    return parsed.ok ? parsed.recipe.roles : undefined;
}
