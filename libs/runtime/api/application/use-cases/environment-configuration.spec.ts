import { EnvironmentConfigurationUseCase } from './environment-configuration.use-case';
import {
    accountFields,
    loginEmailCredential,
    type ConfigurationTransaction,
    type EnvironmentBindings,
} from '../../domain/environment-configuration';

it('returns metadata, enforces optimistic rotation and blocks deletion of a referenced secret', async () => {
    const bindings: EnvironmentBindings = { variables: [], accounts: [] };
    const tx: ConfigurationTransaction = {
        bindings,
        sharedNames: [],
        save: async (_collection, row) => {
            if ('kind' in row) bindings.variables = [row];
        },
        remove: jest.fn(),
        audit: jest.fn(),
        queueSetup: jest.fn(),
    };
    const writeEnvironment = jest.fn();
    const useCase = new EnvironmentConfigurationUseCase(
        { ensure: jest.fn() } as never,
        {} as never,
        undefined as never,
        { list: async () => bindings, change: async (_owner, fn) => fn(tx) },
        { get: async () => ({ repositoryId: 'r' }) } as never,
        { get: async () => undefined } as never,
        { list: async () => [] } as never,
        { writeEnvironment } as never,
    );
    const caller = { organizationId: 'org', environmentId: 'env', actor: 'owner', credentials: true, user: {} };
    const body = { name: 'ADMIN_TOKEN', scope: 'e2e', kind: 'secret', value: 'fixture-password' };
    const created = await useCase.change(caller, 'variables', 'create', undefined, body);
    expect(writeEnvironment).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(await useCase.view(caller))).not.toMatch(/secretRef|secretVersion|fixture-password/);
    await expect(
        useCase.change(caller, 'variables', 'rotate', created.id, { version: 0, value: 'other-password' }),
    ).rejects.toThrow(/changed/);
    await expect(
        useCase.change({ ...caller, credentials: false }, 'variables', 'rotate', created.id, {
            version: 1,
            value: 'other-password',
        }),
    ).rejects.toThrow(/owner/);
    expect(writeEnvironment).toHaveBeenCalledTimes(1);
    await useCase.change(caller, 'variables', 'rotate', created.id, { version: 1, value: 'other-password' });
    expect(writeEnvironment.mock.calls[0][2]).not.toEqual(writeEnvironment.mock.calls[1][2]);
    bindings.accounts.push({
        ...bindings.variables[0],
        ...accountFields({
            method: 'header_token',
            role: 'member',
            header: 'Authorization',
            service: 'api',
            variableId: created.id,
        }),
    });
    await expect(useCase.change(caller, 'variables', 'delete', created.id, { version: 2 })).rejects.toThrow(
        /uses this secret/,
    );
    expect(tx.remove).not.toHaveBeenCalled();
});

describe('environment credentials do not outlive their binding', () => {
    function rig(deleteEnvironment: jest.Mock = jest.fn()) {
        const bindings: EnvironmentBindings = { variables: [], accounts: [] };
        const tx: ConfigurationTransaction = {
            bindings,
            sharedNames: [],
            save: async (_collection, row) => {
                if ('kind' in row) bindings.variables = [row];
            },
            remove: jest.fn(async () => {
                bindings.variables = [];
            }),
            audit: jest.fn(),
            queueSetup: jest.fn(),
        };
        const writeEnvironment = jest.fn();
        const useCase = new EnvironmentConfigurationUseCase(
            { ensure: jest.fn() } as never,
            {} as never,
            undefined as never,
            { list: async () => bindings, change: async (_owner, fn) => fn(tx) },
            { get: async () => ({ repositoryId: 'r' }) } as never,
            { get: async () => undefined } as never,
            { list: async () => [] } as never,
            { writeEnvironment, deleteEnvironment } as never,
        );
        const caller = { organizationId: 'org', environmentId: 'env', actor: 'owner', credentials: true, user: {} };
        return { useCase, caller, writeEnvironment, deleteEnvironment, bindings };
    }

    it('a rotation destroys the superseded credential once the change is committed', async () => {
        const { useCase, caller, writeEnvironment, deleteEnvironment } = rig();
        const created = await useCase.change(caller, 'variables', 'create', undefined, { name: 'ADMIN_TOKEN', scope: 'e2e', kind: 'secret', value: 'fixture-password' });
        expect(deleteEnvironment).not.toHaveBeenCalled();
        const [, , firstRef, firstVersion] = writeEnvironment.mock.calls[0];
        await useCase.change(caller, 'variables', 'rotate', created.id, { version: 1, value: 'other-password' });
        expect(deleteEnvironment).toHaveBeenCalledTimes(1);
        expect(deleteEnvironment).toHaveBeenCalledWith('org', 'env', firstRef, firstVersion);
        // The new one stays.
        expect(writeEnvironment.mock.calls[1][2]).not.toBe(firstRef);
    });

    it('deleting the binding destroys its credential', async () => {
        const { useCase, caller, writeEnvironment, deleteEnvironment } = rig();
        const created = await useCase.change(caller, 'variables', 'create', undefined, { name: 'ADMIN_TOKEN', scope: 'e2e', kind: 'secret', value: 'fixture-password' });
        await useCase.change(caller, 'variables', 'delete', created.id, { version: 1 });
        expect(deleteEnvironment).toHaveBeenCalledWith('org', 'env', writeEnvironment.mock.calls[0][2], writeEnvironment.mock.calls[0][3]);
    });

    it('a store that cannot destroy it does not undo the committed rotation', async () => {
        const { useCase, caller, deleteEnvironment } = rig(jest.fn(async () => Promise.reject(new Error('delete answered 503'))));
        const created = await useCase.change(caller, 'variables', 'create', undefined, { name: 'ADMIN_TOKEN', scope: 'e2e', kind: 'secret', value: 'fixture-password' });
        await expect(useCase.change(caller, 'variables', 'rotate', created.id, { version: 1, value: 'other-password' })).resolves.toMatchObject({ version: 2 });
        expect(deleteEnvironment).toHaveBeenCalledTimes(1);
    });
});

describe('a test account keeps its email in the vault beside its password', () => {
    function rig() {
        const bindings: EnvironmentBindings = { variables: [], accounts: [] };
        const failAudit = { times: 0 };
        const tx: ConfigurationTransaction = {
            bindings,
            sharedNames: [],
            save: async (collection, row) => {
                if (collection === 'accounts') bindings.accounts = [...bindings.accounts.filter((r) => (r as { id: string }).id !== (row as { id: string }).id), row as never];
            },
            remove: jest.fn(async (_c, id) => {
                bindings.accounts = bindings.accounts.filter((r) => (r as { id: string }).id !== id);
            }),
            audit: jest.fn(async () => {
                if (failAudit.times-- > 0) throw new Error('audit down');
            }),
            queueSetup: jest.fn(),
        };
        // The vault creates an entry once (cas 0): a name already taken is refused.
        const entries = new Set<string>();
        const writeEnvironment = jest.fn(async (_o: string, _e: string, ref: string, version: number, _value: string) => {
            if (entries.has(ref + ':' + version)) throw new Error('entry exists');
            entries.add(ref + ':' + version);
        });
        const deleteEnvironment = jest.fn(async (_o: string, _e: string, ref: string, version: number) => void entries.delete(ref + ':' + version));
        const useCase = new EnvironmentConfigurationUseCase(
            { ensure: jest.fn() } as never,
            {} as never,
            undefined as never,
            {
                list: async () => bindings,
                // A failed change rolls back: the rows it saved are not kept.
                change: async (_owner, fn) => {
                    const snapshot = [...bindings.accounts];
                    try {
                        return await fn(tx);
                    } catch (e) {
                        bindings.accounts = snapshot;
                        throw e;
                    }
                },
            },
            { get: async () => ({ repositoryId: 'r' }) } as never,
            { get: async () => undefined } as never,
            { list: async () => [] } as never,
            { writeEnvironment, deleteEnvironment } as never,
        );
        const caller = { organizationId: 'org', environmentId: 'env', actor: 'owner', credentials: true, user: {} };
        return { useCase, caller, writeEnvironment, deleteEnvironment, bindings, failAudit };
    }
    const body = { method: 'email_password', role: 'admin', email: 'qa@example.test', loginUrl: '/login', value: 'fixture-password' };

    it('writes the email as its own vault entry with a random id kept on the account, and retires it on an edit and a delete', async () => {
        const { useCase, caller, writeEnvironment, deleteEnvironment, bindings } = rig();
        const created = await useCase.change(caller, 'accounts', 'create', undefined, body);
        const first = bindings.accounts[0].emailSecretRef!;
        expect(first).toMatch(/^[0-9a-f-]{36}$/);
        expect(writeEnvironment).toHaveBeenCalledWith('org', 'env', first, 1, 'qa@example.test');
        await useCase.change(caller, 'accounts', 'edit', created.id, { version: 1, email: 'other@example.test' });
        const next = bindings.accounts[0].emailSecretRef!;
        expect(next).not.toBe(first);
        expect(writeEnvironment).toHaveBeenCalledWith('org', 'env', next, 1, 'other@example.test');
        expect(deleteEnvironment).toHaveBeenCalledWith('org', 'env', first, 1);
        await useCase.change(caller, 'accounts', 'delete', created.id, { version: 2 });
        expect(deleteEnvironment).toHaveBeenCalledWith('org', 'env', next, 1);
    });

    it('a change that fails after the vault write leaves no entry behind, and the same edit succeeds on retry', async () => {
        const { useCase, caller, writeEnvironment, deleteEnvironment, bindings, failAudit } = rig();
        const created = await useCase.change(caller, 'accounts', 'create', undefined, body);
        const before = bindings.accounts[0].emailSecretRef!;
        failAudit.times = 1;
        await expect(useCase.change(caller, 'accounts', 'edit', created.id, { version: 1, email: 'other@example.test' })).rejects.toThrow('audit down');
        const orphan = writeEnvironment.mock.calls.at(-1)![2];
        expect(deleteEnvironment).toHaveBeenCalledWith('org', 'env', orphan, 1);
        await useCase.change(caller, 'accounts', 'edit', created.id, { version: 1, email: 'other@example.test' });
        const retried = writeEnvironment.mock.calls.at(-1)![2];
        expect(retried).not.toBe(orphan);
        expect(bindings.accounts[0].emailSecretRef).toBe(retried);
        expect(before).not.toBe(retried);
    });
    it('an edit or a rotation that keeps the email keeps its vault entry, so a Run pinned to it still reads it', async () => {
        const { useCase, caller, writeEnvironment, deleteEnvironment, bindings } = rig();
        const created = await useCase.change(caller, 'accounts', 'create', undefined, body);
        const email = bindings.accounts[0].emailSecretRef!;
        const password = { ref: bindings.accounts[0].secretRef!, version: bindings.accounts[0].secretVersion! };
        writeEnvironment.mockClear();
        await useCase.change(caller, 'accounts', 'edit', created.id, { version: 1, loginUrl: '/sign-in' });
        await useCase.change(caller, 'accounts', 'rotate', created.id, { version: 2, value: 'other-password' });
        expect(bindings.accounts[0].emailSecretRef).toBe(email);
        expect(writeEnvironment.mock.calls.map((c) => c[4])).toEqual(['other-password']);
        expect(deleteEnvironment.mock.calls).toEqual([['org', 'env', password.ref, password.version]]);
    });
    it('an account saved before its email had an entry gets one on its next save, even with the same email', async () => {
        const { useCase, caller, writeEnvironment, bindings } = rig();
        const created = await useCase.change(caller, 'accounts', 'create', undefined, body);
        bindings.accounts[0] = { ...bindings.accounts[0], emailSecretRef: null };
        writeEnvironment.mockClear();
        await useCase.change(caller, 'accounts', 'edit', created.id, { version: 1, loginUrl: '/sign-in' });
        const ref = bindings.accounts[0].emailSecretRef!;
        expect(ref).toMatch(/^[0-9a-f-]{36}$/);
        expect(writeEnvironment).toHaveBeenCalledWith('org', 'env', ref, 1, 'qa@example.test');
    });
    it('refuses to change an account to another method, and neither writes nor destroys a vault entry for it', async () => {
        const { useCase, caller, writeEnvironment, deleteEnvironment, bindings } = rig();
        const created = await useCase.change(caller, 'accounts', 'create', undefined, body);
        const email = bindings.accounts[0].emailSecretRef!;
        writeEnvironment.mockClear();
        await expect(useCase.change(caller, 'accounts', 'edit', created.id, { version: 1, method: 'header_token', header: 'X-Key', service: 'api' })).rejects.toThrow('Create a new binding to change its kind or method');
        expect(writeEnvironment).not.toHaveBeenCalled();
        expect(deleteEnvironment).not.toHaveBeenCalled();
        expect(bindings.accounts[0]).toMatchObject({ method: 'email_password', emailSecretRef: email });
    });
});
