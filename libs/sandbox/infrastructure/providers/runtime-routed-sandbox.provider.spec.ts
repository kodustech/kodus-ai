import type {
    CreateSandboxParams,
    ISandboxProvider,
    SandboxInstance,
} from '@libs/sandbox/domain/contracts/sandbox.provider';
import { PlatformType } from '@libs/core/domain/enums';
import {
    RuntimeRoutedSandboxProvider,
    type RuntimeSandboxAdmission,
} from '@libs/sandbox/infrastructure/providers/runtime-routed-sandbox.provider';

const LICENSED = 'org-licensed';
const UNLICENSED = 'org-unlicensed';

const params = (organizationId?: string): CreateSandboxParams => ({
    cloneUrl: 'https://git.example.com/acme/app.git',
    authToken: 't',
    branch: 'feature',
    platform: PlatformType.GITHUB,
    ...(organizationId ? { organizationId } : {}),
});

function provider(type: 'runtime' | 'e2b' | 'local', available = true) {
    const runs: string[] = [];
    const instance: SandboxInstance = {
        type,
        sandboxId: `${type}-1`,
        repoDir: '/workspace/repo',
        remoteCommands: {} as SandboxInstance['remoteCommands'],
        cleanup: async () => {},
        run: async (command) => {
            runs.push(command);
            return { stdout: type, exitCode: 0 };
        },
        readFile: async () => type,
        writeFile: async () => {},
    };
    const p = {
        isAvailable: jest.fn(() => available),
        createSandboxWithRepo: jest.fn(async () => instance),
        reconnectSandbox: jest.fn(async () => instance),
    } satisfies ISandboxProvider;
    return { p, runs };
}

function make(
    gate: RuntimeSandboxAdmission['isEnabledFor'] = async (org) =>
        org === LICENSED,
    opts: { runtimeAvailable?: boolean; decisionTimeoutMs?: number } = {},
) {
    const runtime = provider('runtime', opts.runtimeAvailable ?? true);
    const fallback = provider('e2b');
    const admission = { isEnabledFor: jest.fn(gate) };
    const router = new RuntimeRoutedSandboxProvider(
        runtime.p,
        fallback.p,
        admission,
        opts.decisionTimeoutMs,
    );
    return { router, runtime, fallback, admission };
}

describe('the Runtime sandbox goes only to the orgs it is licensed to', () => {
    it('a licensed org gets a Runtime sandbox', async () => {
        const { router, runtime, fallback, admission } = make();
        const sandbox = await router.createSandboxWithRepo(params(LICENSED));
        expect(sandbox.type).toBe('runtime');
        expect(admission.isEnabledFor).toHaveBeenCalledWith(LICENSED);
        expect(runtime.p.createSandboxWithRepo).toHaveBeenCalledWith(
            params(LICENSED),
        );
        expect(fallback.p.createSandboxWithRepo).not.toHaveBeenCalled();
    });

    it('an org that is not licensed gets the fallback', async () => {
        const { router, runtime, fallback } = make();
        const sandbox = await router.createSandboxWithRepo(params(UNLICENSED));
        expect(sandbox.type).toBe('e2b');
        expect(fallback.p.createSandboxWithRepo).toHaveBeenCalledWith(
            params(UNLICENSED),
        );
        expect(runtime.p.createSandboxWithRepo).not.toHaveBeenCalled();
    });

    it('no organization gets the fallback, without asking the gate', async () => {
        const { router, runtime, admission } = make(async () => true);
        const sandbox = await router.createSandboxWithRepo(params());
        expect(sandbox.type).toBe('e2b');
        expect(admission.isEnabledFor).not.toHaveBeenCalled();
        expect(runtime.p.createSandboxWithRepo).not.toHaveBeenCalled();
    });

    it('a gate that throws gets the fallback, never the Runtime', async () => {
        const { router, runtime } = make(async () => {
            throw new Error('license service down');
        });
        const sandbox = await router.createSandboxWithRepo(params(LICENSED));
        expect(sandbox.type).toBe('e2b');
        expect(runtime.p.createSandboxWithRepo).not.toHaveBeenCalled();
    });

    it('a gate that does not answer in time gets the fallback', async () => {
        const { router, runtime } = make(() => new Promise<boolean>(() => {}), {
            decisionTimeoutMs: 5,
        });
        const sandbox = await router.createSandboxWithRepo(params(LICENSED));
        expect(sandbox.type).toBe('e2b');
        expect(runtime.p.createSandboxWithRepo).not.toHaveBeenCalled();
    });

    it('a Runtime that is not configured sends a licensed org to the fallback, without asking the gate', async () => {
        const { router, runtime, admission } = make(undefined, {
            runtimeAvailable: false,
        });
        const sandbox = await router.createSandboxWithRepo(params(LICENSED));
        expect(sandbox.type).toBe('e2b');
        expect(admission.isEnabledFor).not.toHaveBeenCalled();
        expect(runtime.p.createSandboxWithRepo).not.toHaveBeenCalled();
        expect(router.isAvailable()).toBe(true);
    });

    it("a Runtime create that fails is not retried on the fallback: the error is the caller's", async () => {
        const { router, runtime, fallback } = make();
        runtime.p.createSandboxWithRepo.mockRejectedValueOnce(
            new Error('cell full'),
        );
        await expect(
            router.createSandboxWithRepo(params(LICENSED)),
        ).rejects.toThrow('cell full');
        expect(fallback.p.createSandboxWithRepo).not.toHaveBeenCalled();
    });

    it('a sandbox stays on the provider it started on, and its commands never ask the gate', async () => {
        let licensed = true;
        const { router, runtime, fallback, admission } = make(
            async () => licensed,
        );

        const session = await router.createSandboxWithRepo(params(LICENSED));
        licensed = false; // revoked mid-session
        await expect(session.run('git status')).resolves.toMatchObject({
            stdout: 'runtime',
        });
        await expect(session.readFile('/workspace/repo/a.ts')).resolves.toBe(
            'runtime',
        );
        expect(runtime.runs).toEqual(['git status']);
        expect(fallback.runs).toEqual([]);
        expect(admission.isEnabledFor).toHaveBeenCalledTimes(1);

        // The next sandbox is a new session: it is decided again.
        const next = await router.createSandboxWithRepo(params(LICENSED));
        expect(next.type).toBe('e2b');
        expect(admission.isEnabledFor).toHaveBeenCalledTimes(2);
    });

    it('a joiner reconnects through the fallback provider that owns the local checkout', async () => {
        const { router, fallback } = make();
        const localId = '/tmp/kodus-sandbox-local-1';

        const joined = await router.reconnectSandbox(localId);

        expect(fallback.p.reconnectSandbox).toHaveBeenCalledWith(localId);
        expect(joined?.type).toBe('e2b');
    });
});
