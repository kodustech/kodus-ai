import { MAX_ENVIRONMENT_ACCOUNTS } from '@libs/runtime/contracts/environment-bindings';
import { openSecret, sealingKeyFrom } from '@libs/runtime/run/sealed-secret';
import { EnvironmentBindingInputs } from './environment-binding-inputs.service';
import {
    accountFields,
    variableFields,
    validateDestinations,
    type EnvironmentBindings,
} from '../domain/environment-configuration';

const key = '1'.repeat(64);
const owner = { organizationId: 'org', environmentId: 'env' };
const ref = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const meta = { id: ref, version: 1, updatedAt: 'now', updatedBy: 'owner', secretRef: ref, secretVersion: 1 };
const variable = (name: string, scope: string, secret = false) => ({
    ...meta,
    ...variableFields({ name, scope, kind: secret ? 'secret' : 'plain', plainValue: secret ? null : 'test' }),
});
const account = {
    ...meta,
    ...accountFields({
        role: 'admin',
        method: 'header_token',
        header: 'Authorization',
        scheme: 'Bearer',
        service: 'api',
        tokenEnv: 'ADMIN_AUTH',
    }),
};
function setup() {
    const bindings: EnvironmentBindings = {
        variables: [variable('REGION', 'e2e'), variable('APP_TOKEN', 'both', true)],
        accounts: [account],
    };
    const service = new EnvironmentBindingInputs({ list: async () => bindings, change: jest.fn() }, {
        secretSealKey: key,
    } as never);
    return { service, bindings };
}
it('keeps the same immutable version for every shard and pins the rotated version on the next Run', async () => {
    const { service, bindings } = setup();
    const first = await service.pin(owner, 'run-1', true);
    bindings.accounts[0] = { ...account, secretVersion: 2 };
    const next = await service.pin(owner, 'run-2', true);
    const open = (reference: string, run: string) => JSON.parse(openSecret(reference, sealingKeyFrom(key), run));
    expect(first.suite?.plain).toEqual({ REGION: 'test' });
    expect(first.app?.APP_TOKEN).toMatch(/^sealed:/);
    for (const _shard of [0, 1])
        expect(open(first.suite!.credentials.ADMIN_AUTH, 'run-1')).toMatchObject({
            ...owner,
            consumer: 'suite',
            destination: 'ADMIN_AUTH',
            version: 1,
        });
    expect(open(next.roles!.admin.reference, 'run-2')).toMatchObject({
        ...owner,
        destination: 'admin',
        service: 'api',
        header: 'Authorization',
        scheme: 'Bearer',
        version: 2,
    });
    expect(() => open(first.roles!.admin.reference, 'run-2')).toThrow();
    expect(JSON.stringify(first)).not.toContain(ref);
});
it('strips app, suite and role grants for untrusted commits', async () => {
    const { service } = setup();
    expect(await service.pin(owner, 'fork', false)).toEqual({
        suite: { plain: { REGION: 'test' }, credentials: {} },
        roles: undefined,
        app: undefined,
    });
});
it.each(['PATH', 'LD_PRELOAD', 'KODY_TOKEN', 'bad name'])('rejects unsafe variable %s', (name) =>
    expect(() => variable(name, 'e2e')).toThrow(),
);
it('rejects duplicate aliases, roles, shared names and orphaned references', () => {
    const { bindings } = setup();
    expect(() => validateDestinations(bindings, ['REGION'])).toThrow();
    expect(() => validateDestinations({ ...bindings, variables: [variable('ADMIN_AUTH', 'e2e')] }, [])).toThrow();
    expect(() => validateDestinations({ ...bindings, accounts: [account, account] }, [])).toThrow();
    expect(() => validateDestinations({ variables: [], accounts: [{ ...account, variableId: ref }] }, [])).toThrow();
});

it('refuses more accounts than a claim can mask (8), and takes exactly 8', () => {
    const roles = (n: number) => Array.from({ length: n }, (_, i) => ({ ...account, role: `role${i}`, tokenEnv: `TOKEN_${i}` }));
    expect(() => validateDestinations({ variables: [], accounts: roles(MAX_ENVIRONMENT_ACCOUNTS) }, [])).not.toThrow();
    expect(() => validateDestinations({ variables: [], accounts: roles(MAX_ENVIRONMENT_ACCOUNTS + 1) }, [])).toThrow(/8 accounts/);
});

it('keeps the previous suite override while a scope change is rebuilding or blocked', async () => {
    const { bindings } = setup();
    const store = {
        list: jest.fn(async (_owner: unknown, serving?: { revision?: string }) => ({
            ...bindings,
            previousSuiteOverrides: serving?.revision === 'new' ? undefined : { REGION: 'previous' },
        })),
        change: jest.fn(),
    };
    const service = new EnvironmentBindingInputs(store, { secretSealKey: key } as never);
    expect((await service.pin(owner, 'before', false, 'old')).suite?.plain.REGION).toBe('previous');
    expect((await service.pin(owner, 'after', false, 'new')).suite?.plain.REGION).toBe('test');
});
