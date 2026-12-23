import { PlatformType } from '@libs/core/domain/enums';
import type { CreateSandboxParams } from '@libs/sandbox/domain/contracts/sandbox.provider';

jest.mock('e2b', () => ({
    CommandExitError: class extends Error {},
    Sandbox: class {},
}));

import { E2BSandboxService } from './e2b-sandbox.service';

/** The repository and the refspec follow `--`, so git reads them as such. */
describe('E2B checkout: the repository and the refspec are not options', () => {
    const service = new E2BSandboxService({ get: () => undefined } as never);
    const params: CreateSandboxParams = {
        cloneUrl: 'https://github.com/org/repo',
        branch: 'topic',
        baseBranch: 'main',
        platform: PlatformType.GITHUB,
        authToken: '',
    };

    it('puts -- before the url in the checkout fetch and in the base fetch', async () => {
        const run = jest
            .fn()
            .mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
        const sdk = { commands: { run } } as never;

        await service['cloneRepository'](sdk, params);
        await service['fetchBaseBranch'](sdk, params);

        const fetches = run.mock.calls
            .map(([cmd]) => String(cmd))
            .filter((cmd) => cmd.includes('git fetch'));
        expect(fetches).toHaveLength(2);
        for (const cmd of fetches) {
            expect(cmd).toMatch(/git fetch --depth=\d+ -- '/);
        }
    });
});
