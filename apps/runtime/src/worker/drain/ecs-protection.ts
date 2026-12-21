// ECS task scale-in protection through the container agent (PUT $ECS_AGENT_URI/task-protection/v1/state, agent >= 1.65.0).
// A protected task is not stopped by a rolling deployment until protection is cleared or expires, so a worker that is
// still running Runs holds it, renews it while alive, and clears it once drained (worker/drain). Expiry bounds a hung
// task. On with RUNTIME_EXECUTOR_ID=@auto when ECS gave the task ECS_AGENT_URI (shared/config.ts), off otherwise. It needs
// ecs:UpdateTaskProtection and ecs:GetTaskProtection on the task role. A failure (AccessDeniedException while the
// permission is not granted, a throttle, the agent down) is logged at warn once per reason and never thrown: protection
// only delays a stop, it never decides one, and the drain goes on without it.

export interface TaskProtection {
    /** Protects the task for `minutes` from now (a renewal is the same call). */
    enable(minutes: number): Promise<void>;
    clear(): Promise<void>;
}

/** How long one protection call holds: a hung task loses it within this. */
export const PROTECTION_MINUTES = 20;
/** How often a live task renews it. */
export const PROTECTION_RENEW_MS = 5 * 60_000;

type Log = (fields: { msg: string } & Record<string, unknown>) => void;

/** The agent's answer: `{protection}` on success, `{failure: {Reason}}` or `{error: {Code}}` when it did not apply. */
type AgentAnswer = { failure?: { Reason?: unknown } | null; error?: { Code?: unknown } | null } | null;

/** A reason fit for a log field: the agent's code or reason (AccessDeniedException, TASK_NOT_VALID, ...), never its message. */
const reasonOf = (value: unknown, fallback: string): string => (typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : fallback);

export class EcsTaskProtection implements TaskProtection {
    private readonly warned = new Set<string>();

    constructor(
        private readonly settings: { agentUri: string } | undefined,
        private readonly log: Log,
        private readonly warn: Log,
        private readonly fetchImpl: typeof fetch = fetch,
    ) {}

    enable(minutes: number): Promise<void> {
        return this.put({ ProtectionEnabled: true, ExpiresInMinutes: minutes });
    }

    clear(): Promise<void> {
        return this.put({ ProtectionEnabled: false });
    }

    private async put(body: { ProtectionEnabled: boolean; ExpiresInMinutes?: number }): Promise<void> {
        if (!this.settings) return;
        let reason: string | undefined;
        try {
            const res = await this.fetchImpl(`${this.settings.agentUri}/task-protection/v1/state`, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(5_000),
            });
            // The agent answers JSON; a body that is not (a proxy's error page) leaves the HTTP status to speak.
            const text = await res.text();
            const answer = (text.trimStart().startsWith('{') ? JSON.parse(text) : null) as AgentAnswer;
            if (answer?.error) reason = reasonOf(answer.error.Code, 'agent_error');
            else if (answer?.failure) reason = reasonOf(answer.failure.Reason, 'agent_failure');
            else if (!res.ok) reason = `http_${res.status}`;
        } catch (e) {
            reason = reasonOf((e as Error)?.name, 'error');
        }
        if (reason === undefined) {
            this.log({ msg: body.ProtectionEnabled ? 'drain.protection_held' : 'drain.protection_cleared', ...(body.ExpiresInMinutes ? { minutes: body.ExpiresInMinutes } : {}) });
            return;
        }
        if (this.warned.has(reason)) return;
        this.warned.add(reason);
        this.warn({ msg: 'drain.protection_failed', enabled: body.ProtectionEnabled, reason });
    }
}
