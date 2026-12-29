import { loginEmailCredential } from '../domain/environment-configuration';
import { EnvironmentBindingInputs } from '../application/environment-binding-inputs.service';

const account = { id: 'a', version: 1, role: 'admin', method: 'email_password', email: 'a@example.test', loginUrl: '/login', secretRef: 'ref-1', secretVersion: 1, variableId: null, emailEnv: null, passwordEnv: null, tokenEnv: null, header: null, scheme: null, service: null, loginCommand: null };
const make = (row: Record<string, unknown> = account) => {
    const sealed: string[] = [];
    const store = { list: async () => ({ variables: [], accounts: [row] }) } as never;
    const config = { sealKey: 'k' } as never;
    const inputs = new EnvironmentBindingInputs(store, config);
    return { inputs, sealed };
};
jest.mock('../application/secret-sealer', () => ({ sealForRuntime: (_c: unknown, body: string) => `sealed:${body}` }));

describe('pin: learned logins', () => {
    const owner = { organizationId: 'o', environmentId: 'e' };
    it('seals an email_password account for consumer login, destination = role, only when trusted', async () => {
        const { inputs } = make();
        const trusted = await inputs.pin(owner, 'run', true);
        const entry = trusted.logins?.admin;
        // The email is a second vault entry the cell reads: no Run request or binding carries it.
        expect(JSON.stringify(trusted)).not.toContain('a@example.test');
        expect(entry).not.toHaveProperty('email');
        const emailBody = JSON.parse(entry!.emailReference.replace('sealed:', ''));
        expect(emailBody).toMatchObject({ consumer: 'login', destination: 'admin.email', version: 1, ref: loginEmailCredential('o', 'e', 'a', 1).secretRef });
        // An account with a stored email entry points at that entry.
        const stored = make({ ...account, emailSecretRef: 'f0f0f0f0-0000-4000-8000-000000000001' });
        const storedBody = JSON.parse((await stored.inputs.pin(owner, 'run', true)).logins!.admin.emailReference.replace('sealed:', ''));
        expect(storedBody).toMatchObject({ ref: 'f0f0f0f0-0000-4000-8000-000000000001', version: 1 });
        const sealedBody = JSON.parse(entry!.reference.replace('sealed:', ''));
        expect(sealedBody).toMatchObject({ consumer: 'login', destination: 'admin', ref: 'ref-1', version: 1 });
        expect(JSON.stringify(trusted)).not.toMatch(/password/i);
    });
    it('seals nothing for an untrusted Run (fork, bot, external finding)', async () => {
        const { inputs } = make();
        expect((await inputs.pin(owner, 'run', false)).logins).toBeUndefined();
    });
});
