import { PlatformType } from '@libs/core/domain/enums';

import { CloneParamsResolverService } from './clone-params-resolver.service';

/**
 * Regression coverage for issue #1541.
 *
 * A CLI review against a repository on a self-managed git host (GitLab
 * self-managed, Bitbucket Server, Gitea/Forgejo, GHES) used to clone from
 * github.com: the CLI can only infer a platform from well-known SaaS
 * hostnames, so `inferredPlatform` arrives undefined, the resolver defaulted
 * to GITHUB, and the GitHub clone params then overwrote the real remote with
 * `https://github.com/<fullName>`.
 */

const SELF_MANAGED_HOST = 'git.acme.com';
const GITLAB_TOKEN = 'glpat-self-managed';

const cliContext = (remote: string, inferredPlatform?: PlatformType) =>
    ({
        gitContext: { remote, branch: 'feature/x', inferredPlatform },
    }) as any;

const pipelineContext = () =>
    ({
        origin: 'cli',
        organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
    }) as any;

/** The workspace's stored selection: one list of repositories per Git connection. */
const selectionOf = (
    ...connections: Array<{ connection: string; repositories: object[] }>
) =>
    ({
        findAllOfTeamByConfigKey: jest.fn(async () =>
            connections.map((entry) => ({
                integration: { uuid: entry.connection },
                configValue: entry.repositories,
            })),
        ),
    }) as any;

// The undefined-platform path (resolve the connected integration, never
// assume GitHub) is covered against the real adapters in
// clone-params-resolver.contract.spec.ts.
describe('CloneParamsResolverService (CLI mode, self-managed host)', () => {
    const REMOTE = `https://${SELF_MANAGED_HOST}/group/repo.git`;

    let service: CloneParamsResolverService;
    let codeManagementService: {
        getCloneParams: jest.Mock;
        connectionIdFor: jest.Mock;
    };

    beforeEach(() => {
        codeManagementService = {
            connectionIdFor: jest.fn().mockResolvedValue(undefined),
            // Stands in for CodeManagementService resolving the team's
            // connected self-managed GitLab.
            getCloneParams: jest.fn(async (params: any) => ({
                url: `https://${SELF_MANAGED_HOST}/${params.repository.fullName}`,
                provider: PlatformType.GITLAB,
                auth: { type: 'token', token: GITLAB_TOKEN },
            })),
        };

        service = new CloneParamsResolverService(
            codeManagementService as any,
            selectionOf({
                connection: 'conn-1',
                repositories: [
                    {
                        id: '42',
                        name: 'group/repo',
                        http_url: `https://${SELF_MANAGED_HOST}/group/repo`,
                    },
                ],
            }),
        );
    });

    it('still honors an explicitly inferred platform', async () => {
        const result = await service.resolve(
            pipelineContext(),
            cliContext(REMOTE, PlatformType.GITLAB),
        );

        expect(codeManagementService.getCloneParams).toHaveBeenCalledWith(
            expect.anything(),
            PlatformType.GITLAB,
        );
        expect(new URL(result!.url).hostname).toBe(SELF_MANAGED_HOST);
    });

    it('resolves an scp-like SSH remote against the same host', async () => {
        const result = await service.resolve(
            pipelineContext(),
            cliContext(`git@${SELF_MANAGED_HOST}:group/repo.git`),
        );

        expect(new URL(result!.url).hostname).toBe(SELF_MANAGED_HOST);
        expect(result?.authToken).toBe(GITLAB_TOKEN);
    });

    it('trusts the integration when its host differs from the remote', async () => {
        // Internal DNS alias / mirror / vanity hostname: the remote and the
        // configured integration name the same server differently. Rejecting
        // that would regress a setup that works today.
        const result = await service.resolve(
            pipelineContext(),
            cliContext('https://git-mirror.acme.com/group/repo.git'),
        );

        expect(result?.authToken).toBe(GITLAB_TOKEN);
        expect(result?.platform).toBe(PlatformType.GITLAB);
        // The credential goes to the server the connection names.
        expect(new URL(result!.url).hostname).toBe(SELF_MANAGED_HOST);
    });

    it('sends no stored credential to the remote when the connection gives no address', async () => {
        codeManagementService.getCloneParams.mockResolvedValue({
            provider: PlatformType.GITLAB,
            auth: { type: 'token', token: GITLAB_TOKEN },
        });

        const result = await service.resolve(
            pipelineContext(),
            cliContext(
                'https://git-mirror.acme.com/group/repo.git',
                PlatformType.GITLAB,
            ),
        );

        expect(result?.url).toBe('https://git-mirror.acme.com/group/repo.git');
        expect(result?.authToken).toBe('');
        expect(result?.authUsername).toBeUndefined();
    });
});

/**
 * The CLI names a repository only by its remote. With several Git
 * connections in the workspace, the clone has to be routed to the connection
 * listing that repository, found by its full name, not by a placeholder id.
 */
describe('CloneParamsResolverService (CLI mode, several Git connections)', () => {
    const REMOTE = 'https://github.com/acme-two/storefront.git';
    const OF_A = {
        id: '1',
        name: 'storefront',
        full_name: 'acme-one/storefront',
        http_url: 'https://github.com/acme-one/storefront',
    };
    const OF_B = {
        id: '2',
        name: 'storefront',
        full_name: 'Acme-Two/storefront',
        http_url: 'https://github.com/Acme-Two/storefront',
    };

    const build = (
        selection = selectionOf(
            { connection: 'conn-a', repositories: [OF_A] },
            { connection: 'conn-b', repositories: [OF_B] },
        ),
    ) => {
        // Stands in for CodeManagementService: whatever it is asked to
        // clone, it answers with the connection's credential.
        const codeManagementService = {
            connectionIdFor: jest.fn().mockResolvedValue(undefined),
            getCloneParams: jest.fn(async () => ({
                url: 'https://github.com/Acme-Two/storefront',
                provider: PlatformType.GITHUB,
                auth: { type: 'token', token: 'token-of-b' },
            })),
        };
        return {
            service: new CloneParamsResolverService(
                codeManagementService as any,
                selection,
            ),
            codeManagementService,
        };
    };

    it('clones the selected repository the remote names, as stored, through its connection', async () => {
        const { service, codeManagementService } = build();

        const result = await service.resolve(
            pipelineContext(),
            cliContext(REMOTE, PlatformType.GITHUB),
        );

        expect(codeManagementService.getCloneParams).toHaveBeenCalledTimes(1);
        expect(codeManagementService.getCloneParams).toHaveBeenCalledWith(
            {
                repository: {
                    id: '2',
                    defaultBranch: 'feature/x',
                    fullName: 'Acme-Two/storefront',
                    name: 'storefront',
                },
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                    integrationId: 'conn-b',
                },
            },
            PlatformType.GITHUB,
        );
        expect(result?.authToken).toBe('token-of-b');
        expect(result?.url).toBe('https://github.com/Acme-Two/storefront');
    });

    it.each([
        ['another repository of a selected owner', 'acme-two/payroll'],
        ['a repository of another owner', 'someone-else/storefront'],
    ])(
        'does not use the stored credential for %s the workspace did not select',
        async (_name, fullName) => {
            const { service, codeManagementService } = build();
            const remote = `https://github.com/${fullName}.git`;

            const result = await service.resolve(
                pipelineContext(),
                cliContext(remote, PlatformType.GITHUB),
            );

            expect(codeManagementService.getCloneParams).not.toHaveBeenCalled();
            expect(result).toMatchObject({
                url: remote,
                authToken: '',
                platform: PlatformType.GITHUB,
            });
        },
    );

    it('skips the sandbox for a repository not selected on a host no platform is inferred from', async () => {
        const { service, codeManagementService } = build();

        const result = await service.resolve(
            pipelineContext(),
            cliContext(`https://${SELF_MANAGED_HOST}/group/other.git`),
        );

        expect(codeManagementService.getCloneParams).not.toHaveBeenCalled();
        expect(result).toBeNull();
    });

    it('does not use the stored credential when two connections select a repository the remote could name', async () => {
        const { service, codeManagementService } = build(
            selectionOf(
                {
                    connection: 'conn-a',
                    repositories: [
                        {
                            id: '7',
                            name: 'group/repo',
                            http_url: 'https://git-one.example.test/group/repo',
                        },
                    ],
                },
                {
                    connection: 'conn-b',
                    repositories: [
                        {
                            id: '7',
                            name: 'group/repo',
                            http_url: 'https://git-two.example.test/group/repo',
                        },
                    ],
                },
            ),
        );

        await service.resolve(
            pipelineContext(),
            cliContext('https://git-mirror.example.test/group/repo.git'),
        );
        expect(codeManagementService.getCloneParams).not.toHaveBeenCalled();

        // Its own address tells the two apart.
        await service.resolve(
            pipelineContext(),
            cliContext('git@git-two.example.test:group/repo.git'),
        );
        expect(codeManagementService.getCloneParams).toHaveBeenCalledWith(
            expect.objectContaining({
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                    integrationId: 'conn-b',
                },
            }),
            undefined,
        );
    });

    it('clones without the stored credential when the selection cannot be read', async () => {
        const selection = selectionOf();
        selection.findAllOfTeamByConfigKey.mockRejectedValue(
            new Error('unavailable'),
        );
        const { service, codeManagementService } = build(selection);

        const result = await service.resolve(
            pipelineContext(),
            cliContext(REMOTE, PlatformType.GITHUB),
        );

        expect(codeManagementService.getCloneParams).not.toHaveBeenCalled();
        expect(result?.authToken).toBe('');
    });
});

/**
 * Regression coverage for the trial-mode "invalid input syntax for type
 * uuid" prod incident (2026-09-14). Trial/anonymous CLI reviews
 * (public-pr-review.use-case.ts) run with the placeholder
 * `organizationAndTeamData: {organizationId: 'trial', teamId: 'trial'}` —
 * there is no real integration row behind it. Without this fix, a trial
 * review with no PAT still called `getCloneParams` with that placeholder,
 * which Postgres rejected outright on the UUID-typed organization_id column.
 */
describe('CloneParamsResolverService (trial mode, no PAT)', () => {
    const REMOTE = 'https://github.com/octocat/hello-world.git';

    const trialPipelineContext = () =>
        ({
            origin: 'cli',
            organizationAndTeamData: {
                organizationId: 'trial',
                teamId: 'trial',
            },
        }) as any;

    const trialCliContext = (over: Record<string, unknown> = {}) =>
        ({
            isTrialMode: true,
            gitContext: {
                remote: REMOTE,
                branch: 'main',
                inferredPlatform: PlatformType.GITHUB,
            },
            ...over,
        }) as any;

    it('never calls getCloneParams with the trial placeholder org', async () => {
        const getCloneParams = jest.fn();
        const service = new CloneParamsResolverService(
            {
                getCloneParams,
            } as any,
            selectionOf(),
        );

        await service.resolve(trialPipelineContext(), trialCliContext());

        expect(getCloneParams).not.toHaveBeenCalled();
    });

    it('clones anonymously (no token) using the inferred platform', async () => {
        const getCloneParams = jest.fn();
        const service = new CloneParamsResolverService(
            {
                getCloneParams,
            } as any,
            selectionOf(),
        );

        const result = await service.resolve(
            trialPipelineContext(),
            trialCliContext(),
        );

        expect(result?.authToken).toBe('');
        expect(result?.platform).toBe(PlatformType.GITHUB);
        expect(result?.url).toBe(REMOTE);
    });

    it('still uses the PAT path when the trial user supplies one, without calling getCloneParams either', async () => {
        const getCloneParams = jest.fn();
        const service = new CloneParamsResolverService(
            {
                getCloneParams,
            } as any,
            selectionOf(),
        );

        const result = await service.resolve(
            trialPipelineContext(),
            trialCliContext({
                gitContext: {
                    remote: REMOTE,
                    branch: 'main',
                    inferredPlatform: PlatformType.GITHUB,
                    githubPat: 'ghp-user-supplied',
                },
            }),
        );

        expect(getCloneParams).not.toHaveBeenCalled();
        expect(result?.authToken).toBe('ghp-user-supplied');
    });

    // Regression (caught in review, PR #1954): a self-managed host (GitLab
    // CE/EE, GHES, Gitea) the CLI could not infer a platform for must skip
    // the sandbox via the existing `!platform` guard, not get force-assumed
    // as GitHub — that would attempt an anonymous GitHub-shaped clone and
    // fetch the wrong repository entirely (#1541, "Do NOT guess GitHub").
    it('skips the sandbox (does not force GitHub) for a self-managed host trial-mode could not infer', async () => {
        const getCloneParams = jest.fn();
        const service = new CloneParamsResolverService(
            {
                getCloneParams,
            } as any,
            selectionOf(),
        );

        const result = await service.resolve(
            trialPipelineContext(),
            trialCliContext({
                gitContext: {
                    remote: 'https://git.acme-corp.internal/group/repo.git',
                    branch: 'main',
                    inferredPlatform: undefined,
                },
            }),
        );

        expect(getCloneParams).not.toHaveBeenCalled();
        expect(result).toBeNull();
    });
});

describe('CloneParamsResolverService (CLI mode, what git is handed)', () => {
    const SHA = 'a'.repeat(40);

    const resolveWith = async (
        gitContext: Record<string, unknown>,
        over: Record<string, unknown> = { isTrialMode: true },
    ) => {
        const service = new CloneParamsResolverService(
            {
                getCloneParams: jest.fn().mockResolvedValue(null),
                connectionIdFor: jest.fn().mockResolvedValue(undefined),
            } as any,
            selectionOf(),
        );
        return service.resolve(
            {
                origin: 'cli',
                organizationAndTeamData: {
                    organizationId: 'trial',
                    teamId: 'trial',
                },
            } as any,
            {
                ...over,
                gitContext: {
                    branch: 'main',
                    inferredPlatform: PlatformType.GITHUB,
                    ...gitContext,
                },
            } as any,
        );
    };

    it('hands over an http(s) remote with a full commit id', async () => {
        const result = await resolveWith({
            remote: 'https://github.com/acme/app.git',
            mergeBaseSha: SHA,
        });

        expect(result?.url).toBe('https://github.com/acme/app.git');
        expect(result?.checkoutSha).toBe(SHA);
    });

    it('still rewrites the usual scp-like remote to https', async () => {
        const result = await resolveWith({
            remote: 'git@github.com:acme/app.git',
        });

        expect(result?.url).toBe('https://github.com/acme/app');
    });

    it.each([
        ['an option-shaped remote', '--no-such-option@host:a/b'],
        ['an scp-like remote of another user', 'deploy@host.example:a/b'],
        ['ssh with a port', 'ssh://git@host.example:22/a/b'],
        ['a helper prefix', 'x@y:ext::https://host.example/a/b'],
    ])('skips the sandbox for %s', async (_label, remote) => {
        expect(await resolveWith({ remote })).toBeNull();
        expect(
            await resolveWith(
                { remote, githubPat: 'ghp-user-supplied' },
                { isTrialMode: true },
            ),
        ).toBeNull();
        expect(
            await resolveWith({ remote }, { isTrialMode: false }),
        ).toBeNull();
    });

    it.each([
        ['an option-shaped value', '--no-such-option'],
        ['a ref name', 'refs/heads/main'],
        ['a short id', 'a1b2c3d'],
    ])('skips the sandbox when the commit is %s', async (_label, sha) => {
        expect(
            await resolveWith({
                remote: 'https://github.com/acme/app.git',
                mergeBaseSha: sha,
            }),
        ).toBeNull();
    });
});
