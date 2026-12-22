import { createLogger } from '@libs/core/log/logger';
import type {
    CreateSandboxParams,
    ISandboxProvider,
    SandboxInstance,
} from '@libs/sandbox/domain/contracts/sandbox.provider';

/**
 * Whether an organization may have the Runtime's sandbox. Bound to the
 * Runtime's release gate (`RUNTIME_RELEASE_GATE`: released AND licensed,
 * docs/runtime/licensing.md), which keeps its answers per organization.
 */
export interface RuntimeSandboxAdmission {
    isEnabledFor(organizationId: string | undefined): Promise<boolean>;
}

/** How long a sandbox create waits for the gate before it takes the fallback. */
export const RUNTIME_SANDBOX_DECISION_TIMEOUT_MS = 5_000;

/**
 * SANDBOX_PROVIDER=runtime: the Runtime's sandbox for the organizations the
 * Runtime is open to, the deployment's other sandbox (e2b or local) for every
 * other one. Decided once per sandbox, when it is created: the instance a
 * provider returns runs its own commands, so a sandbox stays on the provider
 * it started on for its whole life and no command asks the gate.
 *
 * Fails closed to the fallback, never to the Runtime: no organization, a gate
 * that says no, throws or does not answer in time, or a Runtime that is not
 * configured. A Runtime create that fails stays a failure (the lease manager's
 * retries and capacity waits handle it); it does not move to the fallback.
 */
export class RuntimeRoutedSandboxProvider implements ISandboxProvider {
    private readonly logger = createLogger(RuntimeRoutedSandboxProvider.name);

    constructor(
        private readonly runtime: ISandboxProvider,
        private readonly fallback: ISandboxProvider,
        private readonly admission: RuntimeSandboxAdmission,
        private readonly decisionTimeoutMs = RUNTIME_SANDBOX_DECISION_TIMEOUT_MS,
    ) {}

    isAvailable(): boolean {
        return this.runtime.isAvailable() || this.fallback.isAvailable();
    }

    async createSandboxWithRepo(
        params: CreateSandboxParams,
    ): Promise<SandboxInstance> {
        const provider = (await this.onRuntime(params.organizationId))
            ? this.runtime
            : this.fallback;
        return provider.createSandboxWithRepo(params);
    }

    /** A joiner reconnects to the provider that owns the existing sandbox. */
    async reconnectSandbox(sandboxId: string): Promise<SandboxInstance | null> {
        return (await this.fallback.reconnectSandbox?.(sandboxId)) ?? null;
    }

    private async onRuntime(
        organizationId: string | undefined,
    ): Promise<boolean> {
        if (!organizationId || !this.runtime.isAvailable()) return false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                this.admission.isEnabledFor(organizationId),
                new Promise<boolean>((_, reject) => {
                    timer = setTimeout(
                        () => reject(new Error('timed out')),
                        this.decisionTimeoutMs,
                    );
                }),
            ]);
        } catch (error) {
            this.logger.warn({
                message:
                    'Kody Runtime gate did not answer for a sandbox; using the fallback sandbox',
                context: RuntimeRoutedSandboxProvider.name,
                metadata: {
                    organizationId,
                    reason: error instanceof Error ? error.message : 'error',
                },
            });
            return false;
        } finally {
            clearTimeout(timer);
        }
    }
}
