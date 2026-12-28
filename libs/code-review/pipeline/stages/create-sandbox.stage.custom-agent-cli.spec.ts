jest.mock(
    '@libs/code-review/infrastructure/agents/custom-agent-cli/custom-agent-cli.provisioner',
    () => ({ provisionCustomAgentClis: jest.fn(), planRuntimeCliInstalls: jest.fn(() => []) }),
);

import { provisionCustomAgentClis } from '@libs/code-review/infrastructure/agents/custom-agent-cli/custom-agent-cli.provisioner';

import { ULTRA_RUN_LEASE_TTL_MS } from '@libs/ee/ultra-review/ultra-review.executor';

import { CreateSandboxStage } from './create-sandbox.stage';
import type { SandboxInstance } from '@libs/sandbox/domain/contracts/sandbox.provider';
import { FixedEgressIpUnavailableError } from '@libs/sandbox/domain/egress-plan';

const provision = provisionCustomAgentClis as jest.Mock;

const agent = {
    id: 'agent-1',
    name: 'Lint',
    enabled: true,
    tools: {
        cli: [
            {
                name: 'lintkit',
                install: 'npm install -g lintkit@2.4.1',
                binary: 'lintkit',
                allowedPrefixes: ['check'],
                usage: '',
                runsProjectCode: false,
                allowedDomains: ['api.lintkit.example'],
            },
        ],
    },
};

function build(params: { sandboxType: 'e2b' | 'local' }) {
    const sandbox: any = { type: params.sandboxType, baseBranch: 'main' };
    const leaseManager: any = {
        acquire: jest.fn().mockResolvedValue({ sandbox, leaseId: 'lease-1' }),
        release: jest.fn(),
    };
    const cloneParamsResolver: any = {
        resolve: jest.fn().mockResolvedValue({
            url: 'https://git.example/acme/app.git',
            branch: 'feature',
            platform: 'github',
        }),
    };
    // Custom agents are on for every organization: no feature flag gates
    // the install, so every flag reads off here.
    const featureGate: any = {
        isEnabled: jest.fn().mockResolvedValue(false),
    };
    const organizationService: any = {
        getReleaseTrack: jest.fn().mockResolvedValue('beta'),
    };
    const stage = new CreateSandboxStage(
        leaseManager,
        cloneParamsResolver,
        featureGate,
        organizationService,
    );
    const context: any = {
        origin: 'github',
        organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
        repository: { id: 'repo-1' },
        pullRequest: { number: 7 },
        changedFiles: [{ filename: 'src/app.ts' }],
        codeReviewConfig: { customAgents: [agent] },
    };
    return { stage, context, featureGate, leaseManager };
}

describe('CreateSandboxStage custom agent CLIs', () => {
    beforeEach(() => {
        provision.mockReset();
        provision.mockResolvedValue({
            byAgentId: { 'agent-1': [{ agentId: 'agent-1' }] },
            warnings: [],
        });
    });

    it('installs the CLIs on E2B with no feature flag on', async () => {
        const { stage, context } = build({ sandboxType: 'e2b' });
        const result: any = await (stage as any).executeStage(context);
        expect(provision).toHaveBeenCalledWith(
            expect.objectContaining({ changedFiles: ['src/app.ts'] }),
        );
        expect(result.customAgentClis.byAgentId['agent-1']).toHaveLength(1);
    });

    it('installs for a disabled agent asked for by `@kody -v`', async () => {
        const { stage, context } = build({ sandboxType: 'e2b' });
        context.codeReviewConfig.customAgents = [{ ...agent, enabled: false }];
        context.onlyCustomAgent = 'lint';
        await (stage as any).executeStage(context);
        expect(provision).toHaveBeenCalledWith(
            expect.objectContaining({ onlyCustomAgent: 'lint' }),
        );
    });

    it('asks for no install on a Kodus CLI review, with the reason', async () => {
        const { stage, context } = build({ sandboxType: 'e2b' });
        context.origin = 'cli';
        context.gitContext = {
            remote: 'https://git.example/acme/app.git',
            branch: 'feature',
        };
        await (stage as any).executeStage(context);
        expect(provision).toHaveBeenCalledWith(
            expect.objectContaining({
                skipReason: expect.stringContaining('Kodus CLI reviews'),
            }),
        );
    });

    it('keeps the sandbox when provisioning throws', async () => {
        provision.mockRejectedValue(new Error('boom'));
        const { stage, context } = build({ sandboxType: 'e2b' });
        const result: any = await (stage as any).executeStage(context);
        expect(result.sandboxHandle).toBeDefined();
        expect(result.customAgentClis).toBeUndefined();
    });
});

describe('CreateSandboxStage on a PR whose changed files are all ignored', () => {
    const ignoredFileChanges = [
        { filename: 'package.json', status: 'modified' },
    ];

    beforeEach(() => {
        provision.mockReset();
        provision.mockResolvedValue({ byAgentId: {}, warnings: [] });
    });

    it('creates the sandbox when a custom agent names one of the files (#2172)', async () => {
        const { stage, context } = build({ sandboxType: 'e2b' });
        context.changedFiles = [];
        context.ignoredFileChanges = ignoredFileChanges;
        context.codeReviewConfig.customAgents = [
            { ...agent, scope: { include: ['package.json'] } },
        ];

        const result: any = await (stage as any).executeStage(context);

        expect(result.sandboxHandle).toBeDefined();
        expect(provision).toHaveBeenCalledWith(
            expect.objectContaining({
                changedFiles: [],
                ignoredFiles: ['package.json'],
            }),
        );
    });

    it('creates none when no custom agent names one of them', async () => {
        const { stage, context } = build({ sandboxType: 'e2b' });
        context.changedFiles = [];
        context.ignoredFileChanges = ignoredFileChanges;

        const result: any = await (stage as any).executeStage(context);

        expect(result.sandboxHandle).toBeUndefined();
        expect(provision).not.toHaveBeenCalled();
    });
});

describe('CreateSandboxStage lease on an Ultra review', () => {
    beforeEach(() => {
        provision.mockReset();
        provision.mockResolvedValue(undefined);
    });

    it("keeps the PR's sandbox as long as the Ultra models run; another review keeps the default", async () => {
        const ultra = build({ sandboxType: 'e2b' });
        ultra.context.ultra = { models: [] };
        await (ultra.stage as any).executeStage(ultra.context);
        expect(ultra.leaseManager.acquire.mock.calls[0][2]).toBe(
            ULTRA_RUN_LEASE_TTL_MS,
        );

        const balanced = build({ sandboxType: 'e2b' });
        await (balanced.stage as any).executeStage(balanced.context);
        expect(balanced.leaseManager.acquire.mock.calls[0][2]).toBeUndefined();
    });

    it('a release is never repeated, even after one that threw: a second decrement could free a sandbox in use', async () => {
        const { stage, context, leaseManager } = build({ sandboxType: 'e2b' });
        leaseManager.release.mockRejectedValueOnce(new Error('mongo blip'));
        const sandbox = (await (stage as any).executeStage(context))
            .sandboxHandle as SandboxInstance;
        await expect(sandbox!.cleanup!()).rejects.toThrow('mongo blip');
        await expect(sandbox!.cleanup!()).rejects.toThrow('mongo blip');
        expect(leaseManager.release).toHaveBeenCalledTimes(1);
    });

    it('a cleanup called while the release is in flight waits for that release', async () => {
        const { stage, context, leaseManager } = build({ sandboxType: 'e2b' });
        let settle!: () => void;
        leaseManager.release.mockReturnValueOnce(
            new Promise<void>((resolve) => (settle = resolve)),
        );
        const sandbox = (await (stage as any).executeStage(context))
            .sandboxHandle as SandboxInstance;
        let secondDone = false;
        void sandbox!.cleanup!();
        const second = sandbox!.cleanup!().then(() => (secondDone = true));
        await Promise.resolve();
        expect(secondDone).toBe(false);
        settle();
        await second;
        expect(leaseManager.release).toHaveBeenCalledTimes(1);
    });
});

describe('CreateSandboxStage when the Git host refused the shared network', () => {
    it('continues without a sandbox and keeps the reason for the review warning', async () => {
        const { stage, context, leaseManager } = build({ sandboxType: 'e2b' });
        const blocked = new FixedEgressIpUnavailableError(
            'ip_allow_list',
            'plan',
        );
        leaseManager.acquire.mockRejectedValueOnce(blocked);
        const out = await stage.execute(context);
        expect(out.sandboxHandle).toBeUndefined();
        expect(out.sandboxUnavailableDetail).toBe(blocked.message);
        expect(out.sandboxUnavailableDetail).toContain('Teams and Enterprise');
    });

    it('leaves an ordinary failure without a reason', async () => {
        const { stage, context, leaseManager } = build({ sandboxType: 'e2b' });
        leaseManager.acquire.mockRejectedValueOnce(new Error('e2b down'));
        const out = await stage.execute(context);
        expect(out.sandboxUnavailableDetail).toBeUndefined();
    });
});

describe('CreateSandboxStage records why the review has no sandbox (#2947)', () => {
    const exitError = (stderr: string) =>
        Object.assign(new Error('exit status 128'), { stderr });

    it('says the Git host refused Kodus when it refused the shared network', async () => {
        const { stage, context, leaseManager } = build({ sandboxType: 'e2b' });
        leaseManager.acquire.mockRejectedValueOnce(
            new FixedEgressIpUnavailableError('ip_allow_list', 'turned_off'),
        );
        const out = await stage.execute(context);
        expect(out.sandboxUnavailableCause).toBe('git_host_blocked');
    });

    it.each([
        "fatal: could not read Username for 'https://git.example/acme/app.git': No such device or address",
        "remote: TF401019: The Git repository with name or identifier app does not exist or you do not have permissions for the operation you are attempting.\nfatal: repository 'https://dev.azure.com/acme/project/_git/app/' not found",
    ])(
        'says the host refused the credentials, in words the team can act on: %s',
        async (stderr) => {
            const { stage, context, leaseManager } = build({
                sandboxType: 'e2b',
            });
            leaseManager.acquire.mockRejectedValueOnce(exitError(stderr));
            const out = await stage.execute(context);
            expect(out.sandboxHandle).toBeUndefined();
            expect(out.sandboxUnavailableCause).toBe('repository_access');
            expect(out.sandboxUnavailableDetail).toContain(
                'can read this repository',
            );
        },
    );

    it("keeps the host's own words out of what the team sees: no URL, owner or user name", async () => {
        const { stage, context, leaseManager } = build({ sandboxType: 'e2b' });
        leaseManager.acquire.mockRejectedValueOnce(
            exitError(
                "remote: Repository not found.\nfatal: could not read Username for 'https://jdoe-bot@git.example/acme-corp/billing.git': No such device or address",
            ),
        );
        const out = await stage.execute(context);
        expect(out.sandboxUnavailableCause).toBe('repository_access');
        for (const leaked of ['git.example', 'acme-corp', 'billing', 'jdoe']) {
            expect(out.sandboxUnavailableDetail).not.toContain(leaked);
        }
    });

    it('records no cause for a ref the host no longer has, or an outage', async () => {
        for (const err of [
            exitError("fatal: couldn't find remote ref refs/pull/7/head"),
            new Error('e2b down'),
        ]) {
            const { stage, context, leaseManager } = build({
                sandboxType: 'e2b',
            });
            leaseManager.acquire.mockRejectedValueOnce(err);
            const out = await stage.execute(context);
            expect(out.sandboxUnavailableCause).toBeUndefined();
        }
    });
});
