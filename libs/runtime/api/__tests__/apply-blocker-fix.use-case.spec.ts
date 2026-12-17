import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';

import type { EnvironmentSetupRecord } from '@libs/runtime/run';

import { ApplyBlockerFixUseCase } from '../application/use-cases/apply-blocker-fix.use-case';
import { blockerGroups } from '../application/use-cases/environments.use-cases';

const ORG = 'org-1';
const RECIPE = 'version: 1\nservices:\n  compose:\n    public: web # ready check\n  expose:\n    - { service: web, port: 3000, kind: http }\n';
const user = { uuid: 'user-1', organization: { uuid: ORG } };
const product = {
    environmentId: 'env-1',
    organizationId: ORG,
    teamId: 'team-1',
    repositoryId: 'repo-1',
    repositoryName: 'acme/shop',
};

const setupRecord = (over: Partial<EnvironmentSetupRecord> = {}): EnvironmentSetupRecord => ({
    environmentId: 'env-1',
    organizationId: ORG,
    repositoryId: 'repo-1',
    key: 'k',
    state: 'blocked',
    steps: [],
    blockers: [
        {
            kind: 'toolchain',
            signature: 'compose_up',
            message: 'compose up: exit 1',
            at: '2026-11-03T12:00:00.000Z',
        },
    ],
    failureBundle: {
        services: [
            {
                name: 'api',
                state: 'exited',
                logTail: ['Error: Missing required environment variable: STRIPE_SECRET_KEY'],
            },
        ],
        ports: [],
        disk: [],
        deniedEgress: [],
        redactions: 0,
        truncated: false,
        collectedAt: '2026-11-03T12:00:00.000Z',
    },
    recipe: {
        path: '.kodus/workspace.yaml',
        sha: 'abc',
        state: 'found',
        content: RECIPE,
    },
    requestedAt: '2026-11-03T12:00:00.000Z',
    updatedAt: '2026-11-03T12:00:00.000Z',
    ...over,
});

function make(rec = setupRecord(), opts: { recipeOnBranch?: string | null; submittedRecipe?: string | null; deny?: boolean; runs?: unknown[]; product?: Record<string, unknown>; now?: Date } = {}) {
    const git = {
        getDefaultBranchHead: jest.fn().mockResolvedValue({
            status: 'ok',
            branch: 'main',
            sha: 'f00dbabe1234',
        }),
        readFileAtCommit: jest.fn().mockResolvedValue(opts.recipeOnBranch === undefined ? RECIPE : opts.recipeOnBranch),
        openPullRequestWithFiles: jest.fn().mockResolvedValue({
            number: 41,
            url: 'https://github.com/acme/shop/pull/41',
        }),
    };
    const setups = { request: jest.fn().mockResolvedValue(product) };
    const approveEgress = { execute: jest.fn().mockResolvedValue({}) };
    const authorization = {
        ensure: jest.fn(async () => {
            if (opts.deny) throw new ForbiddenException();
        }),
    };
    const environment = {
        load: jest.fn(async (_u: unknown, id: string) => {
            if (id !== 'env-1') throw new NotFoundException('Environment not found');
            return {
                env: {
                    environmentId: 'env-1',
                    organizationId: ORG,
                    repositoryId: 'repo-1',
                },
                runs: opts.runs ?? [],
            };
        }),
        setup: jest.fn().mockResolvedValue(rec),
    };
    const storedProduct =
        opts.submittedRecipe === undefined
            ? product
            : opts.submittedRecipe === null
              ? { ...product, submittedRecipe: null }
              : {
                    ...product,
                    submittedRecipe: {
                        content: opts.submittedRecipe,
                        keyId: 'user:1',
                        submittedAt: '2026-11-03T12:00:00.000Z',
                    },
                };
    const products = {
        get: jest.fn().mockResolvedValue({ ...storedProduct, ...opts.product }),
        setSubmittedRecipe: jest.fn().mockResolvedValue(undefined),
    };
    const useCase = new ApplyBlockerFixUseCase(
        environment as any,
        products as any,
        authorization as any,
        setups as any,
        approveEgress as any,
        git as any,
        undefined,
        opts.now ? () => opts.now! : undefined,
    );
    return { useCase, git, setups, approveEgress, authorization, products };
}

describe('ApplyBlockerFixUseCase', () => {
    it('applies a recipe fix directly to Kodus DB and requests a rebuild', async () => {
        const t = make();
        const out = await t.useCase.execute({
            user,
            environmentId: 'env-1',
            signature: 'missing_env:STRIPE_SECRET_KEY',
            fixId: 'set_env:STRIPE_SECRET_KEY',
        });
        expect(out).toEqual({
            action: 'set_env',
            setupRequested: true,
        });
        expect(t.git.openPullRequestWithFiles).not.toHaveBeenCalled();
        expect(t.products.setSubmittedRecipe).toHaveBeenCalledWith(
            ORG,
            'env-1',
            expect.objectContaining({
                content: expect.stringContaining('    public: web # ready check\n    env:\n      STRIPE_SECRET_KEY: "kodus-test-value"\n'),
            }),
        );
        expect(t.setups.request).toHaveBeenCalledWith(
            expect.objectContaining({ environmentId: 'env-1' }),
            user,
        );
        expect(t.authorization.ensure).toHaveBeenCalledWith(expect.objectContaining({ action: 'update', repoIds: ['repo-1'] }));
    });

    it('exposes the service port a finished Run needed: appends it to services.expose and requests a rebuild', async () => {
        const runs = [{ runId: 'r1', state: 'partly_tested', prNumber: 7, updatedAt: '2026-12-05T10:00:00.000Z', uncovered: [{ entryPoint: 'unmapped:src/views/Card.vue', reason: 'no_probe', noProbeCause: 'target_not_exposed', unreachableTarget: { service: 'dashboard', port: 8080 } }] }];
        const t = make(setupRecord({ blockers: [], failureBundle: undefined }), { runs });
        const out = await t.useCase.execute({ user, environmentId: 'env-1', signature: 'expose:dashboard:8080', fixId: 'add_expose:dashboard:8080' });
        expect(out).toEqual({ action: 'add_expose', setupRequested: true });
        expect(t.products.setSubmittedRecipe).toHaveBeenCalledWith(
            ORG,
            'env-1',
            expect.objectContaining({
                content: 'version: 1\nservices:\n  compose:\n    public: web # ready check\n  expose:\n    - { service: web, port: 3000, kind: http }\n    - { service: dashboard, port: 8080, kind: http }\n',
                keyId: 'blocker-fix:add_expose:dashboard:8080',
            }),
        );
        expect(t.setups.request).toHaveBeenCalledWith(expect.objectContaining({ environmentId: 'env-1' }), user);
        // Asked again once the environment's saved recipe already exposes it, nothing is applied twice.
        const again = make(setupRecord({ blockers: [], failureBundle: undefined }), { runs, submittedRecipe: RECIPE.replace('port: 3000', 'port: 8080').replace('service: web,', 'service: dashboard,') });
        await expect(again.useCase.execute({ user, environmentId: 'env-1', signature: 'expose:dashboard:8080', fixId: 'add_expose:dashboard:8080' })).rejects.toBeInstanceOf(ConflictException);
    });

    it('refuses when the stored recipe already has the change or is absent', async () => {
        const already = RECIPE.replace(
            '    public: web # ready check\n',
            '    public: web # ready check\n    env:\n      STRIPE_SECRET_KEY: "kodus-test-value"\n',
        );
        await expect(
            make(undefined, { submittedRecipe: already }).useCase.execute({
                user,
                environmentId: 'env-1',
                signature: 'missing_env:STRIPE_SECRET_KEY',
                fixId: 'set_env:STRIPE_SECRET_KEY',
            }),
        ).rejects.toBeInstanceOf(ConflictException);
        const noRecipeSetup = setupRecord({ recipe: { path: '.kodus/workspace.yaml', sha: 'abc', state: 'absent' } });
        await expect(
            make(noRecipeSetup, { submittedRecipe: null }).useCase.execute({
                user,
                environmentId: 'env-1',
                signature: 'missing_env:STRIPE_SECRET_KEY',
                fixId: 'set_env:STRIPE_SECRET_KEY',
            }),
        ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('answers 503 with a plain message when the Git platform fails on openRecipePullRequest', async () => {
        const t = make();
        t.git.getDefaultBranchHead.mockRejectedValue(new Error('Bad credentials - https://docs.github.com/rest'));
        const err = await t.useCase
            .openRecipePullRequest(product, '.kodus/workspace.yaml', 'set_env:STRIPE_SECRET_KEY', 'Set STRIPE_SECRET_KEY', {
                kind: 'set_env',
                name: 'STRIPE_SECRET_KEY',
                value: 'kodus-test-value',
            })
            .catch((e) => e);
        expect(err).toBeInstanceOf(ServiceUnavailableException);
        expect(err.message).toContain('Check the Git integration');
        expect(err.message).not.toContain('Bad credentials');
    });

    // The build's full-access fix is an owner's passthrough approval by what it is, never a reads-only one.
    it("gives the build full access when that is the fix applied", async () => {
        const rec = setupRecord();
        rec.failureBundle!.deniedEgress = [{ host: 'github.com', port: 443, at: '2026-11-03T12:00:00.000Z' }];
        rec.failureBundle!.services = [
            {
                name: 'kodus-boot',
                state: 'exited',
                logTail: ['#9 [api 4/8] RUN curl -fsSL https://github.com/o/r/releases/download/v1/x.tgz', '#9 ERROR: process "/bin/sh -c curl" did not complete successfully: exit code: 7'],
            },
        ];
        const t = make(rec);
        await t.useCase.execute({ user, environmentId: 'env-1', signature: 'external_service:build_egress:github.com', fixId: 'approve_full:github.com' });
        expect(t.approveEgress.execute).toHaveBeenCalledWith(expect.objectContaining({ host: 'github.com', mode: 'passthrough' }));
    });

    it('approves a denied host and sets up again in one click', async () => {
        const rec = setupRecord();
        rec.failureBundle!.deniedEgress = [
            {
                host: 'api.segment.io',
                port: 443,
                at: '2026-11-03T12:00:00.000Z',
            },
        ];
        const t = make(rec);
        const out = await t.useCase.execute({
            user,
            environmentId: 'env-1',
            signature: 'external_service:egress:api.segment.io',
            fixId: 'approve_host:api.segment.io',
        });
        expect(out).toEqual({
            action: 'approve_host',
            host: 'api.segment.io',
            setupRequested: true,
        });
        // One click allows reads only (docs/runtime/egress-allowlist.md §9), and the audit names the blocker and setup.
        expect(t.approveEgress.execute).toHaveBeenCalledWith({
            user,
            environmentId: 'env-1',
            host: 'api.segment.io',
            mode: 'inspected',
            source: 'blocker',
            sourceRef: 'external_service:egress:api.segment.io@k',
        });
        expect(t.setups.request).toHaveBeenCalledWith(product, user);
        // Full access is the card's second step, asked for.
        await t.useCase.execute({ user, environmentId: 'env-1', signature: 'external_service:egress:api.segment.io', fixId: 'approve_host:api.segment.io', mode: 'passthrough' });
        expect(t.approveEgress.execute).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'passthrough' }));
    });

    it('retries the setup for a failure on the Kodus side', async () => {
        const t = make(
            setupRecord({
                blockers: [
                    {
                        kind: 'platform',
                        signature: 'repo_fetch',
                        message: 'download: 502',
                        at: '2026-11-03T12:00:00.000Z',
                    },
                ],
                failureBundle: undefined,
            }),
        );
        await expect(
            t.useCase.execute({
                user,
                environmentId: 'env-1',
                signature: 'repo_fetch',
                fixId: 'retry_setup',
            }),
        ).resolves.toEqual({ action: 'retry_setup', setupRequested: true });
    });

    it('answers a second "Run the setup again" with the setup already on its way, never a second one', async () => {
        const blocked = setupRecord({
            blockers: [{ kind: 'platform', signature: 'repo_fetch', message: 'download: 502', at: '2026-11-03T12:00:00.000Z' }],
            failureBundle: undefined,
        });
        const retry = { user, environmentId: 'env-1', signature: 'repo_fetch', fixId: 'retry_setup' };
        // The first click marked the product row; the worker has not answered it yet.
        const requested = { state: 'setup_requested', setupRequestedAt: '2026-11-03T13:00:00.000Z' };
        const t = make(blocked, { product: requested, now: new Date('2026-11-03T13:02:00.000Z') });
        await expect(t.useCase.execute(retry)).resolves.toEqual({ action: 'retry_setup', setupRequested: true });
        expect(t.setups.request).not.toHaveBeenCalled();
        // A request the worker never answered for hours is taken as lost: a new click starts a setup.
        const stale = make(blocked, { product: requested, now: new Date('2026-11-03T17:00:00.000Z') });
        await stale.useCase.execute(retry);
        expect(stale.setups.request).toHaveBeenCalledTimes(1);
    });

    it('applies only what the catalog offers for that blocker now', async () => {
        const t = make();
        await expect(
            t.useCase.execute({
                user,
                environmentId: 'env-1',
                signature: 'missing_env:STRIPE_SECRET_KEY',
                fixId: 'approve_host:evil.test',
            }),
        ).rejects.toBeInstanceOf(NotFoundException);
        await expect(
            t.useCase.execute({
                user,
                environmentId: 'env-1',
                signature: 'missing_env:OTHER',
                fixId: 'set_env:OTHER',
            }),
        ).rejects.toBeInstanceOf(NotFoundException);
        await expect(
            t.useCase.execute({
                user,
                environmentId: 'env-1',
                signature: 'missing_env:STRIPE_SECRET_KEY',
                fixId: 'use_mock:STRIPE_SECRET_KEY',
            }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(t.git.openPullRequestWithFiles).not.toHaveBeenCalled();
        expect(t.setups.request).not.toHaveBeenCalled();
    });

    it('needs Update on the environment, and another environment is 404', async () => {
        await expect(
            make(undefined, { deny: true }).useCase.execute({
                user,
                environmentId: 'env-1',
                signature: 'repo_fetch',
                fixId: 'retry_setup',
            }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        await expect(
            make().useCase.execute({
                user,
                environmentId: 'env-9',
                signature: 'repo_fetch',
                fixId: 'retry_setup',
            }),
        ).rejects.toBeInstanceOf(NotFoundException);
    });
});

describe('blockerGroups', () => {
    it("shows a recipe fix as a diff, and as plain guidance when there's no recipe to change", () => {
        const [withRecipe] = blockerGroups(setupRecord(), []);
        expect(withRecipe.fixes[0]).toMatchObject({
            who: 'dev',
            recipeDiff: expect.stringContaining('+    env:'),
        });
        expect(withRecipe.fixes[0]).not.toHaveProperty('recipeChange');
        const [noRecipe] = blockerGroups(
            setupRecord({
                recipe: {
                    path: '.kodus/workspace.yaml',
                    sha: 'abc',
                    state: 'absent',
                },
            }),
            [],
        );
        expect(noRecipe.fixes[0].recipeDiff).toBeUndefined();
        expect(noRecipe.fixes[0].detail).toContain('not offered as a PR');
        // A recipe Kodus inferred is not on the default branch yet: the one-field PR waits for the recipe PR.
        const [inferred] = blockerGroups(setupRecord({ recipe: { path: '.kodus/workspace.yaml', sha: 'abc', state: 'found', content: RECIPE, origin: 'inferred' } }), []);
        expect(inferred.fixes[0].recipeDiff).toBeUndefined();
        // Nor is one Kody wrote.
        const [authored] = blockerGroups(setupRecord({ recipe: { path: '.kodus/workspace.yaml', sha: 'abc', state: 'found', content: RECIPE, origin: 'authored' } }), []);
        expect(authored.fixes[0].recipeDiff).toBeUndefined();
    });
});
