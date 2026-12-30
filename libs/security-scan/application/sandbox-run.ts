import type { SandboxInstance } from '@libs/sandbox/domain/contracts/sandbox.provider';

/**
 * A command's result, whatever its exit: E2B throws on any exit but 0
 * (CommandExitError, which carries the exit code and output); that is read
 * back as the result it is, as the local sandbox returns it. A throw with no
 * exit code (a timeout, a lost sandbox) is 124, never success; an abort
 * still throws.
 */
export async function runReadingExit(
    sandbox: SandboxInstance,
    command: string,
    opts: { timeoutMs: number; asRoot?: boolean; signal?: AbortSignal },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    try {
        const r = await sandbox.run(command, {
            timeoutMs: opts.timeoutMs,
            ...(opts.asRoot ? { asRoot: true } : {}),
            ...(opts.signal ? { signal: opts.signal } : {}),
        });
        return {
            exitCode: r.exitCode,
            stdout: r.stdout ?? '',
            stderr: r.stderr ?? '',
        };
    } catch (error) {
        opts.signal?.throwIfAborted();
        const e = error as {
            exitCode?: unknown;
            stdout?: unknown;
            stderr?: unknown;
            message?: unknown;
        };
        return typeof e?.exitCode === 'number'
            ? {
                  exitCode: e.exitCode,
                  stdout: typeof e.stdout === 'string' ? e.stdout : '',
                  stderr: typeof e.stderr === 'string' ? e.stderr : '',
              }
            : {
                  exitCode: 124,
                  stdout: '',
                  stderr: String(e?.message ?? error),
              };
    }
}
