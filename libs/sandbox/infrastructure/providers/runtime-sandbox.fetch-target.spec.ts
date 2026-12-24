import { RuntimeSandboxService } from './runtime-sandbox.service';

/** The repository and the refspec follow `--`, so git reads them as such. */
describe('runtime sandbox checkout: the repository and the refspec are not options', () => {
    const recording = () => {
        const commands: string[] = [];
        const client = {
            configured: true,
            open: jest.fn(async () => ({ state: 'ready' })),
            op: jest.fn(async (_ref: unknown, _step: string, op: any) => {
                if (op.op === 'exec') commands.push(String(op.command));
                return op.op === 'exec'
                    ? { ok: true, exec: { stdout: '', stderr: '', exitCode: 0 } }
                    : { ok: true, content: '', eof: true };
            }),
            renew: jest.fn(async () => undefined),
            release: jest.fn(async () => undefined),
            seal: jest.fn(async () => ({ sealed: true })),
        };
        return { client, commands };
    };

    it.each([
        ['with a token', { authToken: 'ghs_token' }],
        ['without a token', {}],
    ])('puts -- before the url in the checkout and base fetches %s', async (_n, extra) => {
        const { client, commands } = recording();
        const sandbox = await new RuntimeSandboxService(
            { get: () => undefined } as any,
            client as any,
        ).createSandboxWithRepo({
            organizationId: 'org-a',
            cloneUrl: 'https://github.com/acme/app.git',
            branch: 'feature',
            baseBranch: 'main',
            prNumber: 7,
            platform: 'github',
            ...extra,
        } as any);

        const fetches = commands.filter((c) => /git (-c \S+ )?fetch /.test(c));
        expect(fetches.length).toBeGreaterThanOrEqual(2);
        for (const cmd of fetches) {
            expect(cmd).toMatch(/fetch --depth=1 -- /);
        }
        await sandbox.cleanup();
    });
});
