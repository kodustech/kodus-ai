import { EnvironmentConfigurationUseCase } from './environment-configuration.use-case';
import {
    accountFields,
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
