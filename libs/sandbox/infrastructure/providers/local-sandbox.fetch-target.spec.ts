/**
 * The checkout hands git a repository and a refspec. Real git: whatever the
 * two values begin with, git reads them as a repository and a refspec.
 */
import { PlatformType } from '@libs/core/domain/enums';

import { LocalSandboxService } from './local-sandbox.service';

describe('sandbox checkout: the repository and the refspec are not options', () => {
    const create = (over: Record<string, unknown>) =>
        new LocalSandboxService({} as any).createSandboxWithRepo({
            cloneUrl: 'https://git.invalid/acme/app',
            branch: 'feature',
            platform: PlatformType.GITHUB,
            ...over,
        } as any);

    const failure = async (over: Record<string, unknown>) => {
        try {
            const sandbox = await create(over);
            await sandbox.cleanup();
            return '';
        } catch (error) {
            return `${(error as any)?.stderr ?? ''}\n${(error as Error).message}`;
        }
    };

    it('reads a remote that begins with a dash as a repository', async () => {
        const output = await failure({ cloneUrl: '-q', prNumber: 1 });

        expect(output).toContain("'-q'");
        expect(output).not.toContain('does not appear to be a git repository');
    });

    it('reads a commit that begins with a dash as a refspec', async () => {
        const output = await failure({
            cloneUrl: '/nonexistent/kodus-fetch-target.git',
            checkoutSha: '--no-such-option',
        });

        expect(output).not.toMatch(/unknown option/i);
        expect(output).toContain('/nonexistent/kodus-fetch-target.git');
    });
});
