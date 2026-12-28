import type { ProductEnvironment, RuntimeGitPort } from '../domain/ports';
import { RuntimeSetupRequester } from '../application/runtime-setup-requester.service';
import { RETRY_AFTER_MS, RuntimeTemplateSetupRequests } from '../application/template-setup-requests.service';
import { FakeOutbox, NOW, ORG, REPO, SHA, TEAM, clock, config, openSealed, runtimeReleaseGate } from './fixtures';

jest.mock('@libs/core/log/logger', () => ({ createLogger: () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }) }));

const env = (patch: Partial<ProductEnvironment> = {}): ProductEnvironment => ({
    environmentId: 'env-1',
    organizationId: ORG,
    teamId: TEAM,
    repositoryId: REPO,
    repositoryName: 'acme/shop',
    state: 'active',
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    ...patch,
});

const RECIPE = 'version: 1\nservices: {compose: {public: app}}\n';
const git = {
    getDefaultBranchHead: async () => ({ status: 'ok', sha: SHA, branch: 'main' }),
    readFileAtCommit: async () => RECIPE,
};
const tokens = { issue: async () => 'ghs_download_1' };

function world(opts: { envs?: ProductEnvironment[]; pending?: Array<{ organizationId: string; environmentId: string; key: string }>; released?: boolean; noGate?: boolean } = {}) {
    const envs = opts.envs ?? [env()];
    const marked: string[] = [];
    const store = {
        get: async (o: string, e: string) => envs.find((x) => x.organizationId === o && x.environmentId === e) ?? null,
        markSetupRequested: async (_o: string, e: string) => void marked.push(e),
    };
    const outbox = new FakeOutbox();
    const requester = new RuntimeSetupRequester(store as any, git as unknown as RuntimeGitPort, tokens, outbox as any, clock, config());
    const pending = opts.pending ?? [{ organizationId: ORG, environmentId: 'env-1', key: 'template:org-a/env-1:tpl-x' }];
    const reader = { pending: jest.fn(async () => pending) };
    const step = new RuntimeTemplateSetupRequests(reader, store as any, requester, opts.noGate ? undefined : runtimeReleaseGate(opts.released ?? true));
    return { step, outbox, marked, reader };
}
const setups = (o: FakeOutbox) => o.rows.filter((r) => r.payload.event_name === 'runtime.environment.setup_requested').map((r) => r.payload.payload);

describe('when the fleet is waiting for the setup of an environment template', () => {
    it('issues one setup_requested with the template key and bound key for a pending build', async () => {
        const w = world();
        expect(await w.step.run()).toEqual({ pending: 1, requested: 1, skipped: 0, failed: 0 });
        const cmds = setups(w.outbox);
        expect(cmds).toHaveLength(1);
        expect(cmds[0]).toMatchObject({ environmentId: 'env-1', organizationId: ORG, key: 'template:org-a/env-1:tpl-x', boundKey: 'template:org-a/env-1' });
        // A template build is not the environment's own setup: the product state stays.
        expect(w.marked).toEqual([]);
    });

    it('issues nothing when the reader finds no pending build (the environment record already holds the key)', async () => {
        const w = world({ pending: [] });
        expect(await w.step.run()).toEqual({ pending: 0, requested: 0, skipped: 0, failed: 0 });
        expect(setups(w.outbox)).toEqual([]);
    });

    it('issues nothing for an environment the product does not know, or an org the Runtime is not released to', async () => {
        const unknown = world({ pending: [{ organizationId: ORG, environmentId: 'env-gone', key: 'template:org-a/env-gone:tpl-x' }] });
        expect(await unknown.step.run()).toMatchObject({ requested: 0, skipped: 1, failed: 0 });
        const off = world({ released: false });
        // A deployment that binds no gate opens nothing: the paid Runtime is closed by default.
        const unbound = world({ noGate: true });
        expect(await off.step.run()).toMatchObject({ requested: 0, skipped: 1 });
        expect(await unbound.step.run()).toMatchObject({ requested: 0, skipped: 1 });
        expect([...setups(unknown.outbox), ...setups(off.outbox), ...setups(unbound.outbox)]).toEqual([]);
    });

    it('asks for the same key once in this process, and never throws when the request fails or the read does', async () => {
        const w = world();
        await w.step.run();
        expect(await w.step.run()).toMatchObject({ requested: 0, skipped: 1 });
        expect(setups(w.outbox)).toHaveLength(1);

        const broken = world();
        broken.outbox.create = async () => Promise.reject(new Error('db down'));
        expect(await broken.step.run()).toMatchObject({ requested: 0, failed: 1 });
        broken.reader.pending.mockRejectedValueOnce(new Error('read down'));
        expect(await broken.step.run()).toMatchObject({ failed: 1 });
    });
});

// The cron passes every 20 seconds (runtime-template-setups.cron.ts); before a request it mints the repository's token.
it('a request that failed is tried again after its wait, not at every pass', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(NOW.getTime());
    try {
        const w = world();
        const create = w.outbox.create.bind(w.outbox);
        const down = jest.fn(async () => Promise.reject(new Error('db down')));
        w.outbox.create = down;
        expect(await w.step.run()).toMatchObject({ failed: 1 });
        expect(await w.step.run()).toMatchObject({ failed: 0, skipped: 1 });
        expect(down).toHaveBeenCalledTimes(1);

        w.outbox.create = create;
        now.mockReturnValue(NOW.getTime() + RETRY_AFTER_MS);
        expect(await w.step.run()).toMatchObject({ requested: 1 });
        expect(setups(w.outbox)).toHaveLength(1);
    } finally {
        now.mockRestore();
    }
});

describe('RuntimeSetupRequester.request with a key and a bound key', () => {
    it('puts both in the command and seals the tokens to that key', async () => {
        const w = world();
        const requester = new RuntimeSetupRequester({ markSetupRequested: async () => undefined } as any, git as unknown as RuntimeGitPort, tokens, w.outbox as any, clock, config());
        await requester.request(env(), { uuid: 'kodus-template-builder' }, { key: 'template:org-a/env-1:tpl-y', boundKey: 'template:org-a/env-1' });
        const cmd = setups(w.outbox)[0];
        expect(cmd).toMatchObject({ key: 'template:org-a/env-1:tpl-y', boundKey: 'template:org-a/env-1', requestedBy: { userId: 'kodus-template-builder' } });
        expect(openSealed(cmd.repoToken, 'template:org-a/env-1:tpl-y')).toBe('ghs_download_1');
        expect(w.outbox.rows[0].payload.event_name).toBe('runtime.environment.setup_requested');
    });

    it('keeps the default key and marks the environment when no key is given', async () => {
        const w = world();
        const marked: string[] = [];
        const requester = new RuntimeSetupRequester({ markSetupRequested: async (_o: string, e: string) => void marked.push(e) } as any, git as unknown as RuntimeGitPort, tokens, w.outbox as any, clock, config());
        await requester.request(env(), { uuid: 'u' });
        expect(setups(w.outbox)[0].key).toBe(`env-1:${NOW.toISOString()}`);
        expect(setups(w.outbox)[0]).not.toHaveProperty('boundKey');
        expect(marked).toEqual(['env-1']);
    });
});

describe('opt-in default-branch YAML with managed build files', () => {
    const files = [{ path: '.kodus/compose.yml', content: 'services: {}\n' }];
    const saved = { content: 'version: 1\n# saved', files, keyId: 'user', submittedAt: NOW.toISOString() };
    function setup(read: () => Promise<string | null>, follow = true) {
        const readFileAtCommit = jest.fn(read);
        const issue = jest.fn(tokens.issue);
        const requester = new RuntimeSetupRequester({} as any, { ...git, readFileAtCommit } as unknown as RuntimeGitPort, { issue }, new FakeOutbox() as any, clock, config());
        const result = requester.resolve(env({ submittedRecipe: { ...saved, ...(follow ? { followDefaultBranch: true } : {}) } }), 'setup');
        return { result, readFileAtCommit, issue };
    }

    it('pins the YAML to the resolved main SHA and keeps the submitted build files', async () => {
        const { result, readFileAtCommit } = setup(async () => RECIPE);
        expect(await result).toMatchObject({ ref: { sha: SHA }, recipe: { content: RECIPE, files, sha: SHA, origin: 'submitted' } });
        // Besides the recipe, only the compose files the setup records its services from are read.
        expect(readFileAtCommit.mock.calls.filter(([file]: any) => file.path === '.kodus/workspace.yaml')).toHaveLength(1);
        expect(readFileAtCommit).toHaveBeenCalledWith(expect.objectContaining({ sha: SHA, path: '.kodus/workspace.yaml', repositoryId: REPO }));
    });

    it('leaves existing saved recipes alone', async () => {
        const { result, readFileAtCommit } = setup(async () => RECIPE, false);
        expect(await result).toMatchObject({ recipe: { content: saved.content, files } });
        // The saved recipe is not re-read from Git; only the compose files for the setup's services are.
        expect(readFileAtCommit.mock.calls.filter(([file]: any) => file.path === '.kodus/workspace.yaml')).toHaveLength(0);
    });

    it.each([
        [null, 'recipe_unreadable'],
        ['unsupported_platform', 'recipe_unreadable'],
        ['   ', 'recipe_invalid'],
        ['version: 2', 'recipe_invalid'],
        ['version: 1\n#' + 'é'.repeat(33_000), 'recipe_invalid'],
    ] as const)('blocks before token issuance for invalid repository input %#', async (text, kind) => {
        const { result, issue } = setup(async () => text);
        expect((await result).blocker?.kind).toBe(kind);
        expect(issue).not.toHaveBeenCalled();
    });

    it('never silently falls back to the saved copy after a Git failure', async () => {
        const { result, issue } = setup(async () => { throw new Error('unavailable'); });
        expect((await result).blocker?.kind).toBe('git_unavailable');
        expect(issue).not.toHaveBeenCalled();
    });
});
