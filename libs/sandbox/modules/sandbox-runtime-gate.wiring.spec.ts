import 'reflect-metadata';

import { RUNTIME_RELEASE_GATE } from '@libs/runtime/api/domain/ports';
import { RuntimeReleaseGateModule } from '@libs/runtime/api/runtime-release-gate.module';
import { SANDBOX_PROVIDER_TOKEN } from '@libs/sandbox/domain/contracts/sandbox.provider';
import { RuntimeRoutedSandboxProvider } from '@libs/sandbox/infrastructure/providers/runtime-routed-sandbox.provider';
import { SandboxModule } from '@libs/sandbox/modules/sandbox.module';

type FactoryProvider = { provide: unknown; useFactory: (...args: unknown[]) => unknown; inject: unknown[] };

const conf = (env: Record<string, string>) => ({ get: (k: string) => env[k] }) as any;

describe('the sandbox asks the Runtime release gate (SANDBOX_PROVIDER=runtime)', () => {
    const providers = (Reflect.getMetadata('providers', SandboxModule) ?? []) as unknown[];
    const sandboxProvider = providers.find(
        (p) => !!p && typeof p === 'object' && (p as { provide?: unknown }).provide === SANDBOX_PROVIDER_TOKEN,
    ) as FactoryProvider;

    it('imports the gate module through a forward reference, never the Runtime API module', () => {
        const imports = (Reflect.getMetadata('imports', SandboxModule) ?? []) as unknown[];
        const resolved = imports.map((i) =>
            i && typeof i === 'object' && 'forwardRef' in i ? (i as { forwardRef: () => unknown }).forwardRef() : i,
        );
        expect(resolved).toContain(RuntimeReleaseGateModule);
        expect(resolved.map((m) => (m as { name?: string })?.name)).not.toContain('RuntimeApiModule');
    });

    it('hands the gate to the provider choice', async () => {
        expect(sandboxProvider.inject).toContain(RUNTIME_RELEASE_GATE);
        const gate = { isEnabledFor: jest.fn(async (org: string | undefined) => org === 'org-licensed') };
        const args = sandboxProvider.inject.map((token) =>
            token === RUNTIME_RELEASE_GATE
                ? gate
                : typeof token === 'function'
                  ? conf({ SANDBOX_PROVIDER: 'runtime', API_RUNTIME_SANDBOX_URL: 'http://rt:7000', API_RUNTIME_SECRET_SEAL_KEY: 'ab'.repeat(32) })
                  : undefined,
        );
        const provider = sandboxProvider.useFactory(...args) as RuntimeRoutedSandboxProvider;
        expect(provider).toBeInstanceOf(RuntimeRoutedSandboxProvider);
        expect((provider as any).admission).toBe(gate);
    });
});
