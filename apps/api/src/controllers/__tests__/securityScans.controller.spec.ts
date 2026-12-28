import { ForbiddenException, NotFoundException } from '@nestjs/common';

import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';

import { validateSync } from 'class-validator';
import {
    SecurityScansController,
    StartSecurityScanDto,
    SaveSecurityScanScheduleDto,
} from '../securityScans.controller';
import { SecurityScanSchedulesUseCase } from '@libs/security-scan/application/security-scan-schedules.use-case';

describe('SecurityScansController.start', () => {
    const setup = (allowed: string[]) => {
        const startSecurityScan = {
            execute: jest.fn(async () => ({ uuid: 'scan-1' })),
        };
        const authorizationService = {
            ensure: jest.fn(async ({ repoIds }: { repoIds: string[] }) => {
                if (!repoIds.every((id) => allowed.includes(id))) {
                    throw new ForbiddenException();
                }
            }),
            getRepositoryScope: jest.fn(async () => null),
        };
        const controller = new SecurityScansController(
            { user: { uuid: 'u-1', organization: { uuid: 'org-1' } } } as any,
            startSecurityScan as any,
            {} as any,
            {} as any,
            authorizationService as any,
            { isEnabledFor: jest.fn(async () => true) } as any,
            {} as any,
        );
        return { controller, startSecurityScan, authorizationService };
    };

    it('authorizes the repository the scan runs on, and starts nothing for one the caller may not scan', async () => {
        const { controller, startSecurityScan, authorizationService } = setup([
            'repo-allowed',
        ]);

        await expect(
            controller.start({
                teamId: 't-1',
                repositoryId: 'repo-other',
                maxUsd: 5,
            } as any),
        ).rejects.toThrow(ForbiddenException);

        expect(authorizationService.ensure).toHaveBeenCalledWith(
            expect.objectContaining({ repoIds: ['repo-other'] }),
        );
        expect(startSecurityScan.execute).not.toHaveBeenCalled();
    });

    it('starts the scan of a repository the caller may scan, once authorized on it', async () => {
        const { controller, startSecurityScan, authorizationService } = setup([
            'repo-allowed',
        ]);

        await controller.start({
            teamId: 't-1',
            repositoryId: 'repo-allowed',
            maxUsd: 5,
        } as any);

        expect(authorizationService.ensure).toHaveBeenCalledWith(
            expect.objectContaining({ repoIds: ['repo-allowed'] }),
        );

        expect(startSecurityScan.execute).toHaveBeenCalledWith(
            expect.objectContaining({ repositoryId: 'repo-allowed' }),
        );
    });
});

describe('SecurityScansController.cancel', () => {
    const scan = {
        uuid: '507f1f77bcf86cd799439011',
        repository: { id: 'repo-allowed' },
    };

    const setup = (allowed: string[] | null) => {
        const getSecurityScans = {
            get: jest.fn(
                async (
                    _org: string,
                    _id: string,
                    ids: string[] | undefined,
                ) => {
                    if (ids && !ids.includes(scan.repository.id)) {
                        throw new NotFoundException('Security scan not found.');
                    }
                    return scan;
                },
            ),
        };
        const cancelSecurityScan = {
            execute: jest.fn(async () => ({ ...scan, status: 'cancelled' })),
        };
        const authorizationService = {
            getRepositoryScope: jest.fn(async () => allowed),
            check: jest.fn(async () => false),
        };
        const controller = new SecurityScansController(
            { user: { uuid: 'u-1', organization: { uuid: 'org-1' } } } as any,
            {} as any,
            getSecurityScans as any,
            cancelSecurityScan as any,
            authorizationService as any,
            { isEnabledFor: jest.fn(async () => true) } as any,
            {} as any,
        );
        return {
            controller,
            getSecurityScans,
            cancelSecurityScan,
            authorizationService,
        };
    };

    it('cancels a scan of a repository the caller may scan', async () => {
        const {
            controller,
            getSecurityScans,
            cancelSecurityScan,
            authorizationService,
        } = setup(['repo-allowed']);

        await controller.cancel(scan.uuid);

        expect(authorizationService.getRepositoryScope).toHaveBeenCalledWith(
            expect.objectContaining({
                action: Action.Create,
                resource: ResourceType.SecurityScan,
            }),
        );
        expect(getSecurityScans.get).toHaveBeenCalledWith(
            'org-1',
            scan.uuid,
            ['repo-allowed'],
            [],
            { cloudAccounts: false },
        );
        expect(cancelSecurityScan.execute).toHaveBeenCalledWith({
            organizationId: 'org-1',
            scanId: scan.uuid,
        });
    });

    it('loads the scan organization-wide for an organization-wide grant', async () => {
        const { controller, getSecurityScans, cancelSecurityScan } =
            setup(null);

        await controller.cancel(scan.uuid);

        expect(getSecurityScans.get).toHaveBeenCalledWith(
            'org-1',
            scan.uuid,
            undefined,
            [],
            { cloudAccounts: false },
        );
        expect(cancelSecurityScan.execute).toHaveBeenCalled();
    });

    it('answers not found, cancelling nothing, when the caller may not scan that repository', async () => {
        const { controller, cancelSecurityScan } = setup(['repo-other']);

        await expect(controller.cancel(scan.uuid)).rejects.toThrow(
            NotFoundException,
        );
        expect(cancelSecurityScan.execute).not.toHaveBeenCalled();
    });
});

describe('SecurityScansController — reads by a member granted some Git connections', () => {
    // The guard lets a connection-scoped read through only to a handler marked
    // as narrowing it itself.
    it.each([
        'list',
        'get',
        'listSchedules',
        'acceptedRisks',
        'issueDecisions',
        'threatModel',
        'packageCheck',
    ] as const)('%s is marked as narrowing itself', (handler) => {
        expect(
            Reflect.getMetadata(
                'applies_connection_scope',
                SecurityScansController.prototype[handler],
            ),
        ).toBe(true);
    });

    it.each([
        ['acceptedRisks', { operation: 'list', repositoryId: 'repo-gl' }],
        ['threatModel', { operation: 'list', repositoryId: 'repo-gl' }],
        ['packageCheck', { operation: 'read', repositoryId: 'repo-gl' }],
        ['issueDecisions', { operation: 'list', issueId: 'i1' }],
    ] as const)(
        '%s refuses a repository outside the grant',
        async (handler, body) => {
            const refuse = jest
                .fn()
                .mockRejectedValue(new ForbiddenException());
            const read = jest.fn();
            const controller = Object.assign(
                Object.create(SecurityScansController.prototype),
                {
                    request: { user: { organization: { uuid: 'org-1' } } },
                    authorizationService: { ensure: refuse },
                    acceptedRisk: { list: read },
                    threatModels: { list: read },
                    advisoryMonitor: { settings: read },
                    scanDecisions: {
                        load: async () => ({ repository: { id: 'repo-gl' } }),
                        history: read,
                    },
                    organizationId: async () => 'org-1',
                },
            );

            await expect(controller[handler](body)).rejects.toThrow(
                ForbiddenException,
            );
            expect(refuse).toHaveBeenCalledWith(
                expect.objectContaining({
                    action: 'read',
                    repoIds: ['repo-gl'],
                }),
            );
            expect(read).not.toHaveBeenCalled();
        },
    );

    it('lists only the schedules of the repositories the caller sees', async () => {
        const key = { platform: 'GITHUB', host: 'github.com' };
        const stored = [
            { uuid: 'granted', repository: { ...key, id: 'repo-gh' } },
            { uuid: 'ungranted', repository: { ...key, id: 'repo-gl' } },
        ];
        const listSchedules = new SecurityScanSchedulesUseCase(
            { list: jest.fn().mockResolvedValue(stored) } as any,
            {} as any,
            {} as any,
            {
                repositoryScope: jest.fn(async (_org: string, ids: string[]) =>
                    ids.map((id) => ({ ...key, id })),
                ),
            } as any,
        );
        const controller = new SecurityScansController(
            { user: { organization: { uuid: 'org-1' } } } as any,
            {} as any,
            {} as any,
            {} as any,
            {
                check: jest.fn(async () => false),
                getRepositoryScope: jest.fn().mockResolvedValue(['repo-gh']),
            } as any,
            { isEnabledFor: jest.fn().mockResolvedValue(true) } as any,
            listSchedules,
        );

        await expect(controller.listSchedules()).resolves.toEqual([stored[0]]);
    });
});

it.each([true, false])(
    'reads a scan with its cloud account findings only for plugin managers (%s)',
    async (manager) => {
        const get = jest.fn(async () => ({}));
        const check = jest.fn(async () => manager);
        const controller = new SecurityScansController(
            { user: { uuid: 'u-1', organization: { uuid: 'org-1' } } } as any,
            {} as any,
            { get } as any,
            {} as any,
            { getRepositoryScope: jest.fn(async () => null), check } as any,
            { isEnabledFor: jest.fn(async () => true) } as any,
            {} as any,
        );
        await controller.get('scan-1');
        expect(check).toHaveBeenCalledWith(
            expect.objectContaining({
                action: Action.Manage,
                resource: ResourceType.PluginSettings,
            }),
        );
        expect(get).toHaveBeenCalledWith('org-1', 'scan-1', undefined, null, {
            cloudAccounts: manager,
        });
    },
);

it.each(['test', 'disconnect', 'prepare', 'setup'] as const)(
    'requires plugin management before %s',
    async (operation) => {
        const repositoryKeyOf = jest.fn();
        const ensure = jest
            .fn()
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new ForbiddenException());
        const controller = new SecurityScansController(
            { user: { organization: { uuid: 'org' } } } as never,
            { repositoryKeyOf } as never,
            {} as never,
            {} as never,
            { ensure, getRepositoryScope: async () => null } as never,
            { isEnabledFor: async () => true } as never,
            {} as never,
        );
        await expect(
            controller.cloudPlugins({
                operation,
                teamId: 'team',
                repositoryId: 'repo',
            }),
        ).rejects.toThrow(ForbiddenException);
        expect(ensure).toHaveBeenLastCalledWith(
            expect.objectContaining({
                action: Action.Manage,
                resource: ResourceType.PluginSettings,
            }),
        );
        expect(repositoryKeyOf).not.toHaveBeenCalled();
    },
);

it.each([
    ['list', Action.Read],
    ['prepare', Action.Manage],
] as const)(
    'manages team connections from Plugins without a repository: %s needs plugin settings %s',
    async (operation, action) => {
        const ensure = jest.fn().mockRejectedValue(new ForbiddenException());
        const controller = new SecurityScansController(
            { user: { organization: { uuid: 'org' } } } as never,
            {} as never,
            {} as never,
            {} as never,
            { ensure, getRepositoryScope: async () => null } as never,
            { isEnabledFor: async () => true } as never,
            {} as never,
        );
        await expect(
            controller.cloudPlugins({ operation, teamId: 'team' }),
        ).rejects.toThrow(ForbiddenException);
        expect(ensure).toHaveBeenCalledTimes(1);
        expect(ensure).toHaveBeenCalledWith(
            expect.objectContaining({
                action,
                resource: ResourceType.PluginSettings,
            }),
        );
    },
);

it.each([StartSecurityScanDto, SaveSecurityScanScheduleDto])(
    'validates free text for %p',
    (Dto) => {
        const errors = (customInstructions: unknown) =>
            validateSync(
                Object.assign(new Dto(), { customInstructions }),
            ).filter((e) => e.property === 'customInstructions');
        expect(errors('a'.repeat(2000))).toHaveLength(0);
        expect(errors('a'.repeat(2001))).toHaveLength(1);
        expect(errors('😀'.repeat(1001))).toHaveLength(1);
        expect(errors(['a'])).toHaveLength(1);
    },
);

it('accepts only the team’s own repositories as a Terraform source, before saving', async () => {
    const repositoryKeyOf = jest
        .fn()
        .mockResolvedValueOnce({ id: 'mine' })
        .mockRejectedValueOnce(new ForbiddenException());
    const prepare = jest.fn();
    const controller = new SecurityScansController(
        { user: { organization: { uuid: 'org' } } } as never,
        { repositoryKeyOf } as never,
        {} as never,
        {} as never,
        { ensure: jest.fn(), getRepositoryScope: async () => null } as never,
        { isEnabledFor: async () => true } as never,
        {} as never,
        { prepare } as never,
    );
    const config = {
        provider: 'aws',
        iac: {
            kind: 'terraform',
            repositories: [{ id: 'mine' }, { id: 'other-team' }],
        },
    };
    await expect(
        controller.cloudPlugins({
            operation: 'prepare',
            teamId: 'team',
            config,
        } as never),
    ).rejects.toThrow(ForbiddenException);
    expect(repositoryKeyOf.mock.calls).toEqual([
        [{ organizationId: 'org', teamId: 'team' }, 'mine'],
        [{ organizationId: 'org', teamId: 'team' }, 'other-team'],
    ]);
    expect(prepare).not.toHaveBeenCalled();
    await expect(
        controller.cloudPlugins({
            operation: 'prepare',
            teamId: 'team',
            config: { provider: 'aws', iac: { repositories: [{}] } },
        } as never),
    ).rejects.toThrow(/Terraform source/);
    expect(prepare).not.toHaveBeenCalled();
});

it('checks the Terraform repositories and plugin permission before editing a connection', async () => {
    const repositoryKeyOf = jest
        .fn()
        .mockRejectedValueOnce(new ForbiddenException());
    const update = jest.fn().mockResolvedValue({ id: 'c_x' });
    const ensure = jest.fn();
    const controller = new SecurityScansController(
        { user: { organization: { uuid: 'org' } } } as never,
        { repositoryKeyOf } as never,
        {} as never,
        {} as never,
        { ensure, getRepositoryScope: async () => null } as never,
        { isEnabledFor: async () => true } as never,
        {} as never,
        { update } as never,
    );
    const id = 'c_' + 'a'.repeat(32);
    await expect(
        controller.cloudPlugins({
            operation: 'update',
            teamId: 'team',
            id,
            config: {
                iac: { kind: 'terraform', repositories: [{ id: 'other' }] },
            },
        } as never),
    ).rejects.toThrow(ForbiddenException);
    expect(update).not.toHaveBeenCalled();
    expect(ensure).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'manage' }),
    );
    const config = { modules: { posture: true, threats: true } };
    await controller.cloudPlugins({
        operation: 'update',
        teamId: 'team',
        id,
        config,
    } as never);
    expect(update).toHaveBeenCalledWith(
        { organizationId: 'org', teamId: 'team' },
        id,
        config,
    );
});

it.each([StartSecurityScanDto, SaveSecurityScanScheduleDto])(
    'accepts up to three distinct policies on %p',
    (Dto) => {
        const errors = (businessPolicies: unknown) =>
            validateSync(Object.assign(new Dto(), { businessPolicies })).filter(
                (e) => e.property === 'businessPolicies',
            );
        expect(errors([])).toHaveLength(0);
        expect(errors(['Retention', 'Release', 'Orders'])).toHaveLength(0);
        for (const invalid of [
            [' '],
            ['a', 'A '],
            ['a', 'b', 'c', 'd'],
            ['a'.repeat(401)],
            [42],
            ['a\nb'],
        ])
            expect(errors(invalid)).toHaveLength(1);
    },
);

describe('SecurityScansController.advisories', () => {
    it('requires a writable scan in addition to report visibility and records the authenticated user', async () => {
        const scan = {
            repository: { id: 'repo' },
            applicationReport: {},
            analyses: ['supply'],
        };
        const get = jest.fn().mockResolvedValue(scan);
        const configure = jest.fn();
        const checkNow = jest.fn();
        const status = jest.fn();
        const getRepositoryScope = jest.fn(async ({ action, resource }) =>
            action === Action.Create
                ? ['writable']
                : resource === ResourceType.Issues
                  ? ['issues']
                  : ['readable'],
        );
        const controller = new SecurityScansController(
            { user: { uuid: 'owner', organization: { uuid: 'org' } } } as any,
            {} as any,
            { get } as any,
            {} as any,
            { getRepositoryScope } as any,
            { isEnabledFor: async () => true } as any,
            {} as any,
            undefined,
            { configure, checkNow, status } as any,
        );
        get.mockResolvedValueOnce(scan).mockRejectedValueOnce(
            new NotFoundException(),
        );
        await expect(
            controller.advisories('scan', { enabled: true }),
        ).rejects.toThrow(NotFoundException);
        expect(checkNow).not.toHaveBeenCalled();
        expect(get).toHaveBeenNthCalledWith(
            1,
            'org',
            'scan',
            ['readable'],
            ['issues'],
        );
        expect(get).toHaveBeenNthCalledWith(2, 'org', 'scan', ['writable']);
        await controller.advisories('scan', { enabled: false });
        expect(configure).toHaveBeenCalledWith(scan, 'owner', {
            check: false,
        });
        await controller.advisories('scan', { enabled: true });
        expect(checkNow).toHaveBeenCalledWith(scan, 'owner');
    });
});

describe('SecurityScansController.packageCheck', () => {
    const repository = { id: 'repo', platform: 'GITHUB', host: 'github.com' };
    const build = (ensure = jest.fn()) => {
        const monitor = { settings: jest.fn(), configure: jest.fn() };
        const repositoryOf = jest.fn().mockResolvedValue(repository);
        const controller = new SecurityScansController(
            { user: { uuid: 'owner', organization: { uuid: 'org' } } } as any,
            { repositoryOf } as any,
            {} as any,
            {} as any,
            { ensure, getRepositoryScope: async () => null } as any,
            { isEnabledFor: async () => true } as any,
            {} as any,
            undefined,
            monitor as any,
        );
        return { controller, monitor, ensure, repositoryOf };
    };
    const target = { organizationId: 'org', teamId: 'team', repository };
    const body = { teamId: 'team', repositoryId: 'repo' };

    it('reads with read access and sets only with the right to scan that repository', async () => {
        const { controller, monitor, ensure } = build();
        await controller.packageCheck({ ...body, operation: 'read' });
        expect(ensure).toHaveBeenLastCalledWith(
            expect.objectContaining({
                action: Action.Read,
                resource: ResourceType.SecurityScan,
                repoIds: ['repo'],
            }),
        );
        expect(monitor.settings).toHaveBeenCalledWith(target);
        expect(monitor.configure).not.toHaveBeenCalled();
        await controller.packageCheck({
            ...body,
            operation: 'set',
            check: true,
        });
        expect(ensure).toHaveBeenLastCalledWith(
            expect.objectContaining({
                action: Action.Create,
                repoIds: ['repo'],
            }),
        );
        expect(monitor.configure).toHaveBeenCalledWith(target, 'owner', {
            check: true,
            alerts: undefined,
        });
    });

    it('changes nothing for who may not scan the repository', async () => {
        const { controller, monitor, repositoryOf } = build(
            jest.fn().mockRejectedValue(new ForbiddenException()),
        );
        await expect(
            controller.packageCheck({
                ...body,
                operation: 'set',
                alerts: true,
            }),
        ).rejects.toThrow(ForbiddenException);
        expect(repositoryOf).not.toHaveBeenCalled();
        expect(monitor.configure).not.toHaveBeenCalled();
    });
});

describe('SecurityScansController.checks', () => {
    it('reads repository and keys only when each arrives as a single string', async () => {
        const checks = jest.fn().mockResolvedValue([]);
        const controller = new SecurityScansController(
            { user: { uuid: 'owner', organization: { uuid: 'org' } } } as any,
            {} as any,
            { checks } as any,
            {} as any,
            { getRepositoryScope: jest.fn(async () => ['readable']) } as any,
            { isEnabledFor: async () => true } as any,
            {} as any,
        );
        await controller.checks('acme/api', ' K-1 , ,K-2');
        expect(checks.mock.calls[0][3]).toEqual({
            repository: 'acme/api',
            keys: ['K-1', 'K-2'],
        });
        await expect(
            controller.checks(['acme/api', 'acme/web'], ['K-1', 'K-2']),
        ).resolves.toEqual([]);
        expect(checks.mock.calls[1][3]).toEqual({
            repository: undefined,
            keys: undefined,
        });
    });
});

describe('SecurityScansController decisions', () => {
    const build = (request: object, extra: Record<string, unknown> = {}) => {
        const ensure = jest.fn();
        const decide = jest.fn(async () => ({ accepted: true }));
        const ignore = jest.fn(async () => ({ ignored: true }));
        const history = jest.fn(async () => []);
        const scanDecisions = {
            load: jest.fn(async () => ({
                uuid: 'i1',
                repository: { id: 'r1' },
            })),
            dismiss: jest.fn(async () => ({})),
            reopen: jest.fn(async () => ({})),
            history: jest.fn(async () => []),
        };
        const controller = new SecurityScansController(
            request as never,
            { repositoryKeyOf: async () => ({ id: 'r1' }) } as never,
            {} as never,
            {} as never,
            { ensure, getRepositoryScope: async () => null } as never,
            { isEnabledFor: async () => true } as never,
            {} as never,
            { ignore } as never,
            undefined,
            { decide, history, list: jest.fn() } as never,
            undefined,
            scanDecisions as never,
        );
        return {
            controller,
            ensure,
            decide,
            ignore,
            history,
            scanDecisions,
            ...extra,
        };
    };
    const user = {
        uuid: 'u1',
        email: 'a@x.io',
        organization: { uuid: 'org' },
    };

    it('passes who decided to accepted checks and cloud ignores, with the same permissions as before', async () => {
        const { controller, decide, ignore, ensure } = build({ user });
        await controller.acceptedRisks({
            teamId: 't',
            repositoryId: 'r1',
            operation: 'accept',
            config: { key: 'k' },
        } as never);
        expect(decide).toHaveBeenCalledWith(
            'org',
            { id: 'r1' },
            { key: 'k' },
            {
                userId: 'u1',
                email: 'a@x.io',
            },
        );
        expect(ensure).toHaveBeenCalledWith(
            expect.objectContaining({
                action: Action.Create,
                resource: ResourceType.SecurityScan,
            }),
        );
        await controller.cloudPlugins({
            operation: 'ignore',
            teamId: 't',
            id: 'c_' + 'a'.repeat(32),
            config: { key: 'k' },
        } as never);
        expect((ignore.mock.calls[0] as unknown[])[3]).toEqual({
            userId: 'u1',
            email: 'a@x.io',
        });
    });

    it('stores the user id alone when the request has no email', async () => {
        const { controller, decide } = build({
            user: { uuid: 'u2', organization: { uuid: 'org' } },
        });
        await controller.acceptedRisks({
            teamId: 't',
            repositoryId: 'r1',
            operation: 'undo',
            config: { key: 'k', reason: 'x' },
        } as never);
        expect((decide.mock.calls[0] as unknown[])[3]).toEqual({
            userId: 'u2',
            email: undefined,
        });
    });

    it('reads a check history with read access only', async () => {
        const { controller, history, ensure } = build({ user });
        await controller.acceptedRisks({
            teamId: 't',
            repositoryId: 'r1',
            operation: 'history',
            config: { key: 'k' },
        } as never);
        expect(history).toHaveBeenCalledWith('org', { id: 'r1' }, 'k');
        expect(ensure).toHaveBeenCalledWith(
            expect.objectContaining({ action: Action.Read }),
        );
    });

    it('routes issue decisions by operation under the update right on issues', async () => {
        const { controller, scanDecisions, ensure } = build({ user });
        const body = {
            issueId: 'i1',
            category: 'false-positive',
            reason: 'long enough reason',
        };
        await controller.issueDecisions({
            ...body,
            operation: 'dismiss',
        } as never);
        expect(scanDecisions.dismiss).toHaveBeenCalledWith(
            expect.objectContaining({ uuid: 'i1' }),
            expect.objectContaining(body),
            { userId: 'u1', email: 'a@x.io' },
        );
        expect(ensure).toHaveBeenLastCalledWith(
            expect.objectContaining({
                action: Action.Update,
                resource: ResourceType.Issues,
                repoIds: ['r1'],
            }),
        );
        await controller.issueDecisions({
            issueId: 'i1',
            operation: 'reopen',
        } as never);
        expect(scanDecisions.reopen).toHaveBeenCalled();
        await controller.issueDecisions({
            issueId: 'i1',
            operation: 'list',
        } as never);
        expect(scanDecisions.history).toHaveBeenCalled();
        expect(ensure).toHaveBeenLastCalledWith(
            expect.objectContaining({ action: Action.Read }),
        );
    });
});

describe('SecurityScansController.list', () => {
    const setup = () => {
        const getSecurityScans = {
            list: jest.fn(async () => []),
            scannedRepositories: jest.fn(async () => []),
        };
        const controller = new SecurityScansController(
            { user: { uuid: 'u-1', organization: { uuid: 'org-1' } } } as any,
            {} as any,
            getSecurityScans as any,
            {} as any,
            {
                getRepositoryScope: jest.fn(async () => ['repo-allowed']),
                check: jest.fn(async () => false),
            } as any,
            { isEnabledFor: jest.fn(async () => true) } as any,
            {} as any,
        );
        return { controller, getSecurityScans };
    };

    it("lists one repository's scans, within what the caller may see", async () => {
        const { controller, getSecurityScans } = setup();
        await controller.list('20', 'repo-other', 'GITHUB', 'github.com');
        expect(getSecurityScans.list).toHaveBeenCalledWith(
            'org-1',
            ['repo-allowed'],
            20,
            ['repo-allowed'],
            {
                cloudAccounts: false,
                repository: {
                    id: 'repo-other',
                    platform: 'GITHUB',
                    host: 'github.com',
                },
            },
        );
        await controller.scannedRepositories();
        expect(getSecurityScans.scannedRepositories).toHaveBeenCalledWith(
            'org-1',
            ['repo-allowed'],
            { cloudAccounts: false },
        );
    });

    it('takes the repository as text only', async () => {
        const { controller, getSecurityScans } = setup();
        await controller.list('20', { $ne: '' }, ['GITHUB'], undefined);
        expect((getSecurityScans.list.mock.calls as any)[0][4]).toEqual({
            cloudAccounts: false,
        });
    });
});

describe("SecurityScansController on the team's cloud accounts", () => {
    const setup = (manages: boolean) => {
        const start = { execute: jest.fn(async () => ({ uuid: 's' })) };
        const schedules = {
            save: jest.fn(),
            setEnabled: jest.fn(),
            remove: jest.fn(),
        };
        const ensure = jest.fn(async ({ action, resource }: any) => {
            // Someone who may scan every repository, and manages no plugin.
            if (resource === ResourceType.PluginSettings && !manages)
                throw new ForbiddenException();
            expect([action, resource]).toEqual(
                manages
                    ? [Action.Manage, ResourceType.PluginSettings]
                    : [Action.Create, ResourceType.SecurityScan],
            );
        });
        const controller = new SecurityScansController(
            { user: { uuid: 'u', organization: { uuid: 'org' } } } as any,
            start as any,
            {} as any,
            {} as any,
            { ensure, getRepositoryScope: async () => null } as any,
            { isEnabledFor: jest.fn(async () => true) } as any,
            schedules as any,
        );
        const calls = [
            () => controller.start({ teamId: 't', analyses: ['cloud'] } as any),
            () => controller.saveSchedule({ teamId: 't' } as any),
            () =>
                controller.setScheduleEnabled('cloud-t', {
                    teamId: 't',
                    enabled: true,
                }),
            () => controller.removeSchedule('cloud-t', 't'),
        ];
        return { calls, start, schedules };
    };

    it('lets only who manages the cloud connections scan or schedule them', async () => {
        const refused = setup(false);
        for (const call of refused.calls)
            await expect(call()).rejects.toThrow(ForbiddenException);
        expect(refused.start.execute).not.toHaveBeenCalled();
        expect(refused.schedules.save).not.toHaveBeenCalled();
        const allowed = setup(true);
        for (const call of allowed.calls) await call();
        expect(allowed.start.execute).toHaveBeenCalledTimes(1);
    });

    it('accepts a body without a repository, never an empty or null one', () => {
        const errors = (repositoryId?: unknown) =>
            validateSync(
                Object.assign(new StartSecurityScanDto(), {
                    teamId: 't',
                    ...(repositoryId !== undefined && { repositoryId }),
                }),
            ).length;
        expect(errors()).toBe(0);
        expect(errors('r')).toBe(0);
        expect(errors('')).toBe(1);
        expect(errors(null)).toBe(1);
    });
});

describe('SecurityScansController on a repository id two servers share', () => {
    const setup = (scope: string[] | null, named: number) => {
        const execute = jest.fn(async () => ({ uuid: 's' }));
        const act = {
            save: jest.fn(),
            setEnabled: jest.fn(),
            remove: jest.fn(),
            list: jest.fn(),
            decide: jest.fn(),
            mark: jest.fn(),
            settings: jest.fn(),
            configure: jest.fn(),
            dismiss: jest.fn(),
            history: jest.fn(),
            load: async () => ({ uuid: 'i', repository: { id: '1' } }),
        };
        const reached = () =>
            [execute, ...Object.values(act)].reduce(
                (sum, fn) =>
                    sum + (jest.isMockFunction(fn) ? fn.mock.calls.length : 0),
                0,
            );
        const repositoryScope = jest.fn(async () =>
            Array.from({ length: named }, () => ({ id: '1' })),
        );
        const key = async () => ({ id: '1' });
        const controller = new SecurityScansController(
            { user: { uuid: 'u', organization: { uuid: 'org' } } } as any,
            { execute, repositoryKeyOf: key, repositoryOf: key } as any,
            { repositoryScope } as any,
            {} as any,
            {
                ensure: jest.fn(),
                getRepositoryScope: jest.fn(async () => scope),
            } as any,
            { isEnabledFor: async () => true } as any,
            act as any,
            act as any,
            act as any,
            act as any,
            act as any,
            act as any,
        );
        const body = { teamId: 't', repositoryId: '1' };
        const calls = [
            () => controller.start(body as any),
            () => controller.saveSchedule(body as any),
            () =>
                controller.setScheduleEnabled('1', {
                    teamId: 't',
                    enabled: true,
                }),
            () => controller.removeSchedule('1', 't'),
            () => controller.cloudPlugins({ ...body, operation: 'list' }),
            () => controller.acceptedRisks({ ...body, operation: 'list' }),
            () => controller.threatModel({ ...body, operation: 'mark' }),
            () => controller.packageCheck({ ...body, operation: 'set' }),
            () =>
                controller.issueDecisions({
                    issueId: 'i',
                    operation: 'list',
                } as any),
        ];
        return { calls, reached, repositoryScope };
    };

    it('does nothing for a caller whose grant could mean either', async () => {
        // The scope read leaves out an id it cannot tell apart.
        const { calls, reached } = setup(['1'], 0);
        for (const call of calls)
            await expect(call()).rejects.toThrow(/could not be confirmed/);
        expect(reached()).toBe(0);
    });

    it('acts for a caller granted the one repository with that id', async () => {
        const { calls, reached, repositoryScope } = setup(['1'], 1);
        for (const call of calls) await call();
        expect(reached()).toBe(calls.length);
        expect(repositoryScope).toHaveBeenCalledWith('org', ['1']);
    });

    it('never asks for a caller of every repository', async () => {
        const { calls, reached, repositoryScope } = setup(null, 0);
        for (const call of calls) await call();
        expect(reached()).toBe(calls.length);
        expect(repositoryScope).not.toHaveBeenCalled();
    });
});
