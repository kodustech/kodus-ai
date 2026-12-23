import { CodeManagementRepairComments, SandboxRepairWorkspaces } from '../infrastructure/e2e-repair.adapters';
import { loadE2eRepairConfig } from '../infrastructure/runtime-api.config';
import { RuntimeE2eRepairCron } from '../infrastructure/runtime-e2e-repair.cron';

describe('the e2e repair config', () => {
    it('is off until an environment is named, and leaves out an entry that names none without stopping the boot', () => {
        expect(loadE2eRepairConfig(jest.fn(), {})).toEqual({ environments: [], perEnvironmentPerDay: 2 });
        expect(loadE2eRepairConfig(jest.fn(), { API_RUNTIME_E2E_REPAIR_ENVIRONMENTS: ' o1/e1, o2/e2 ,', API_RUNTIME_E2E_REPAIRS_PER_DAY: '99' })).toEqual({
            environments: [{ organizationId: 'o1', environmentId: 'e1' }, { organizationId: 'o2', environmentId: 'e2' }],
            perEnvironmentPerDay: 20,
        });
        for (const bad of ['true', 'e1', 'o/', 'o/e/x']) {
            const told = jest.fn();
            expect(loadE2eRepairConfig(told, { API_RUNTIME_E2E_REPAIR_ENVIRONMENTS: `${bad},o1/e1` }).environments).toEqual([{ organizationId: 'o1', environmentId: 'e1' }]);
            expect(told).toHaveBeenCalledTimes(1);
            expect(told).toHaveBeenCalledWith('API_RUNTIME_E2E_REPAIR_ENVIRONMENTS: entry 1 is not <organizationId>/<environmentId>, so nothing is repaired for it');
        }
    });
});

describe('the e2e repair cron', () => {
    const saved = { ...process.env };
    beforeEach(() => (process.env.API_RUNTIME_ENABLED = 'true'));
    afterEach(() => (process.env = { ...saved }));
    const cron = (enabled: boolean, lock: unknown = { release: jest.fn(async () => undefined) }) => {
        const repair = { enabled, tick: jest.fn(async () => undefined) };
        const locks = { acquire: jest.fn(async () => lock) };
        return { repair, locks, cron: new RuntimeE2eRepairCron(repair as any, locks as any) };
    };
    it('takes no lock while off, and runs on one replica when on', async () => {
        const off = cron(false);
        await off.cron.handleCron();
        expect(off.locks.acquire).not.toHaveBeenCalled();
        const on = cron(true);
        await on.cron.handleCron();
        expect(on.repair.tick).toHaveBeenCalledTimes(1);
        const other = cron(true, null);
        await other.cron.handleCron();
        expect(other.repair.tick).not.toHaveBeenCalled();
    });
});

describe('the e2e repair adapters', () => {
    const repository = { id: 'r', name: 'shop', fullName: 'acme/shop' };
    const codeManagement = {
        connectionIdFor: jest.fn(async () => 'conn'),
        getCloneParams: jest.fn(async () => ({ url: 'https://git/acme/shop', provider: 'GITHUB', auth: { token: 't' } })),
        createIssueComment: jest.fn(async (): Promise<unknown> => ({ id: 1 })),
        getAllCommentsInPullRequest: jest.fn(async (): Promise<any> => []),
    };
    const resolver = { resolve: jest.fn(async (): Promise<any> => repository) };
    const input = { organizationId: 'o', teamId: 't', repositoryId: 'r', repositoryName: 'acme/shop', branch: 'main', sha: 'abc' };
    const sandbox = (type: string) => ({ type, cleanup: jest.fn(async () => undefined), run: jest.fn(), remoteCommands: { grep: jest.fn(async () => 'hit'), listDir: jest.fn(async () => 'dir'), exec: jest.fn() } });
    const workspaces = (s: any, available = true) => {
        const provider = { isAvailable: () => available, createSandboxWithRepo: jest.fn(async () => s) };
        return { provider, port: new SandboxRepairWorkspaces(provider as any, codeManagement as any, resolver as any) };
    };

    it('clones the failing commit through the connection of the repository, and hands on only search and listing', async () => {
        const s = sandbox('e2b');
        const { provider, port } = workspaces(s);
        const w = (await port.open(input))!;
        expect(provider.createSandboxWithRepo).toHaveBeenCalledWith({ cloneUrl: 'https://git/acme/shop', authToken: 't', platform: 'GITHUB', branch: 'main', checkoutSha: 'abc', organizationId: 'o', teamId: 't', sandboxMetadata: { purpose: 'runtime-e2e-repair' } });
        expect(codeManagement.getCloneParams).toHaveBeenCalledWith({ organizationAndTeamData: { organizationId: 'o', teamId: 't', integrationId: 'conn' }, repository: { ...repository, defaultBranch: 'main' } });
        expect(Object.keys(w).sort()).toEqual(['close', 'grep', 'listDir']);
        expect(await w.grep('x', '.')).toBe('hit');
        await w.close();
        expect(s.cleanup).toHaveBeenCalled();
    });

    it('opens nothing without a sandbox or for a repository the team does not hold', async () => {
        const none = sandbox('null');
        expect(await workspaces(none).port.open(input)).toBeNull();
        expect(none.cleanup).toHaveBeenCalled();
        expect(await workspaces(sandbox('e2b'), false).port.open(input)).toBeNull();
        resolver.resolve.mockResolvedValueOnce(null);
        expect(await workspaces(sandbox('e2b')).port.open(input)).toBeNull();
    });

    it('says whether the platform took the comment', async () => {
        const comments = new CodeManagementRepairComments(codeManagement as any, resolver as any);
        const post = { ...input, prNumber: 7, body: 'b', marker: '<!-- m -->', mayBePosted: false };
        expect(await comments.post(post)).toBe(true);
        expect(codeManagement.createIssueComment).toHaveBeenCalledWith({ organizationAndTeamData: { organizationId: 'o', teamId: 't', integrationId: 'conn' }, repository: { id: 'r', name: 'shop' }, prNumber: 7, body: 'b\n\n<!-- m -->' });
        codeManagement.createIssueComment.mockResolvedValueOnce(null);
        expect(await comments.post(post)).toBe(false);
        expect(codeManagement.getAllCommentsInPullRequest).not.toHaveBeenCalled();
        codeManagement.createIssueComment.mockClear();
        codeManagement.getAllCommentsInPullRequest.mockResolvedValueOnce([{ body: 'b\n\n<!-- m -->' }]);
        expect(await comments.post({ ...post, mayBePosted: true })).toBe(true);
        expect(codeManagement.createIssueComment).not.toHaveBeenCalled();
        expect(await comments.post({ ...post, mayBePosted: true })).toBe(true);
        expect(codeManagement.createIssueComment).toHaveBeenCalledTimes(1);
        codeManagement.getAllCommentsInPullRequest.mockResolvedValueOnce(null);
        await expect(comments.post({ ...post, mayBePosted: true })).rejects.toThrow(new Error('the comments of the pull request could not be read'));
        expect(codeManagement.createIssueComment).toHaveBeenCalledTimes(1);
    });
});
