import type { ConfiguredRoles } from '@libs/runtime/contracts/environment-bindings';
import { type EnvError, type EnvironmentRuntime, isEnvError } from '@libs/runtime/environment';
import type { Probe } from '@libs/runtime/probe';
import { parseRecipe, type RecipeRole } from '@libs/runtime/protocol/recipe';

import { isSecurityViolation } from './security-violation';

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

export type RolePrepared =
    /** The probe to send: no `role`, the header set (or the probe itself when it names no role). */
    | { probe: Probe }
    /** The role could not be resolved: the probe is not sent. `failure` names the role and the reason, never the value. */
    | { failure: string }
    /** The machine or the link failed: the round ends as that error. */
    | { error: EnvError };

const forms = (value: string): string[] => {
    const b64 = Buffer.from(value).toString('base64');
    return [value, b64, b64.replace(/=+$/, ''), Buffer.from(value).toString('base64url')];
};

/** The role values of one Run, and the one place that reads them. */
export class RunRoles {
    private readonly cache = new Map<string, string>();
    private readonly values = new Set<string>();
    private readonly envOf = new Map<string, string>();

    private readonly cellRoles: Set<string>;
    readonly roles: Record<string, RecipeRole>;
    constructor(yaml: Record<string, RecipeRole>, configured: ConfiguredRoles = {}) {
        this.cellRoles = new Set(Object.keys(configured));
        this.roles = { ...yaml };
        for (const [name, { service, header, scheme }] of Object.entries(configured)) {
            this.roles[name] = { service, header, ...(scheme ? { scheme } : {}), env: 'CELL_MANAGED' };
        }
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

    private async read(env: Pick<EnvironmentRuntime, 'exec'>, claimId: string, name: string, role: RecipeRole, stepId: string): Promise<{ value: string } | { failure: string } | { error: EnvError }> {
        const cached = this.cache.get(`${claimId}\0${name}`);
        if (cached !== undefined) return { value: cached };
        const what = `role "${name}" (${role.header} from ${role.env} of ${role.service})`;
        const out = await env.exec(claimId, { stepId, command: `printenv ${role.env}`, service: role.service, timeoutMs: ROLE_EXEC_TIMEOUT_MS });
        if (isSecurityViolation(out)) return { error: out };
        if (isEnvError(out)) return { failure: `${what} could not be read: ${out.code}` };
        if (out.transport !== 'ok') return { failure: `${what} could not be read: the connection to the machine was lost` };
        // The cell masks what looks like a secret in an exec result: a masked value is not the credential.
        if (out.stdout.includes('[redacted:')) return { failure: `${what} could not be read: the cell masked the value, so it cannot be sent` };
        if (out.exitCode !== 0) return { failure: `${what} is not set in that service (printenv exited ${out.exitCode})` };
        const value = out.stdout.replace(/\r?\n$/, '');
        if (!value.trim()) return { failure: `${what} is empty in that service` };
        if (/[\r\n]/.test(value)) return { failure: `${what} is not one line` };
        if (value.length < ROLE_VALUE_MIN_CHARS) return { failure: `${what} is shorter than ${ROLE_VALUE_MIN_CHARS} characters: too short to mask in an answer without damaging it` };
        // Known before anything else reads the value, so nothing after this can carry it unmasked.
        this.values.add(value);
        this.envOf.set(value, role.env);
        this.cache.set(`${claimId}\0${name}`, value);
        return { value };
    }

    /**
     * Reads every role on a claim, whatever fails (a role that cannot be read has no value to mask), so the commands the
     * planner explores with are masked too: the machine's shell fills "$ENV" in them, and the output goes back to the model.
     */
    async prime(env: Pick<EnvironmentRuntime, 'exec'>, claimId: string, stepIdOf: (n: number) => string): Promise<void> {
        for (const [n, [name, role]] of Object.entries(this.roles).entries()) if (!this.cellRoles.has(name)) await this.read(env, claimId, name, role, stepIdOf(n));
    }

    /**
     * The probe as the claim's cell may receive it. `stepId` is the exec's: derived by the caller from the round's, so a
     * resumed workflow reuses it. A probe that names no role is returned as it is.
     */
    async prepare(args: { env: Pick<EnvironmentRuntime, 'exec'>; claimId: string; probe: Probe; stepId: string }): Promise<RolePrepared> {
        const spec = args.probe.spec;
        if (spec.kind !== 'http' || spec.role === undefined) return { probe: args.probe };
        const name = spec.role;
        const role = this.roles[name];
        if (!role) return { failure: `role "${name}" is not declared in the recipe` };
        if (this.cellRoles.has(name)) {
            if (role.service !== spec.target.service) return { failure: `role "${name}" is restricted to service "${role.service}"` };
            // The cell resolves this handle after claim and service authorization.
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
export const runRolesOf = (roles: Record<string, RecipeRole> | undefined, configured?: ConfiguredRoles): RunRoles | undefined => (Object.keys(roles ?? {}).length || Object.keys(configured ?? {}).length ? new RunRoles(roles ?? {}, configured) : undefined);

/**
 * The probe as the claim's cell may receive it, whether the Run has roles or not: without them a probe that names one
 * is not sent (the cell never takes `role`).
 */
export async function prepareRole(roles: RunRoles | undefined, args: { env: Pick<EnvironmentRuntime, 'exec'>; claimId: string; probe: Probe; stepId: string }): Promise<RolePrepared> {
    if (roles) return roles.prepare(args);
    const spec = args.probe.spec;
    return spec.kind === 'http' && spec.role !== undefined ? { failure: `role "${spec.role}" is not declared in the recipe` } : { probe: args.probe };
}

/** The roles of a recipe text (the base's, as the Run boots it); none when it has no roles or does not parse. */
export function rolesOfRecipe(content: string | null | undefined): Record<string, RecipeRole> | undefined {
    if (!content) return undefined;
    const parsed = parseRecipe(content);
    return parsed.ok ? parsed.recipe.roles : undefined;
}
