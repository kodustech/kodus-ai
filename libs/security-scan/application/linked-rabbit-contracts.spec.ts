import { execFileSync, execSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    LinkedRabbitContracts,
    refCandidates,
} from './linked-rabbit-contracts';
import { SecurityScanRecord } from '../domain/security-scan.types';

const key = (id: string) => ({
    id,
    name: id,
    fullName: 'org/' + id,
    platform: 'GITHUB',
    host: 'example.test',
    defaultBranch: 'main',
});
const scan = {
    uuid: 'scan-1',
    organizationId: 'org',
    teamId: 'team',
    requestedBy: { userId: 'owner' },
    repository: key('api'),
} as SecurityScanRecord;
const checkout = (root: string, name: string, source: string) => {
    const path = join(root, name);
    const git = (...args: string[]) =>
        execFileSync('git', ['-C', path, ...args], { encoding: 'utf8' }).trim();
    execFileSync('git', ['init', '-q', path]);
    writeFileSync(join(path, 'service.ts'), source);
    writeFileSync(
        join(path, 'api.yaml'),
        'openapi: 3.1.0\ninfo: { title: Orders, version: "1" }\npaths: {}',
    );
    git('add', 'service.ts', 'api.yaml');
    git(
        '-c',
        'user.name=Contract Test',
        '-c',
        'user.email=test@example.test',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-qm',
        'fixture',
    );
    return {
        repoDir: path,
        revision: git('rev-parse', 'HEAD'),
        run: async (command: string) => {
            try {
                return {
                    stdout: execSync(command, { encoding: 'utf8' }),
                    exitCode: 0,
                };
            } catch (error) {
                return { stdout: '', exitCode: error.status };
            }
        },
        cleanup: jest.fn(),
    };
};

it.each([false, true])(
    'matches HTTP documents across authorized checkouts and marks revoked links partial (RabbitMQ present: %s)',
    async (rabbit) => {
        const root = mkdtempSync(join(tmpdir(), 'rabbit-contract-'));
        try {
            const api = checkout(
                root,
                'api',
                !rabbit
                    ? ''
                    : `import { AmqpConnection } from '@golevelup/nestjs-rabbitmq';
class Api {
 constructor(private bus: AmqpConnection) {}
 send(id: string) { return this.bus.publish('orders', 'order.created', {id}); }
}`,
            );
            const worker = checkout(
                root,
                'worker',
                !rabbit
                    ? ''
                    : `import { RabbitSubscribe } from '@golevelup/nestjs-rabbitmq';
class Worker {
 @RabbitSubscribe({exchange: 'orders', routingKey: 'order.created'})
 run(event: Event) { return this.storage.save({owner: event.tenantId}); }
}`,
            );
            const getCloneParams = jest.fn(async () => ({
                url: 'https://example.test/org/worker',
            }));
            const service = new LinkedRabbitContracts(
                {
                    findOne: async () => ({
                        toObject: () => ({ uuid: 'owner' }),
                    }),
                } as any,
                {
                    getRepositoryScope: async ({ action }) =>
                        action === 'create' ? ['api'] : ['api', 'worker'],
                } as any,
                {
                    repositoryScope: async (_org, ids: string[]) =>
                        ids.map(key),
                } as any,
                {
                    findByKey: async () => ({
                        configValue: {
                            configs: {
                                linkedRepositories: [
                                    { repository: 'org/revoked' },
                                    { repository: 'org/worker' },
                                ],
                            },
                        },
                    }),
                } as any,
                {
                    findByOrganizationAndConfigKey: async () => [
                        {
                            team: { uuid: 'team' },
                            integration: { uuid: 'conn', platform: 'GITHUB' },
                            configValue: ['worker', 'revoked'].map((id) => ({
                                ...key(id),
                                full_name: 'org/' + id,
                                http_url: 'https://example.test/org/' + id,
                            })),
                        },
                    ],
                } as any,
                {
                    validateOrganizationLicense: async () => ({
                        valid: true,
                        planType: 'teams',
                        subscriptionStatus: 'active',
                    }),
                } as any,
                {} as any,
                { getDefaultBranch: async () => 'main', getCloneParams } as any,
                { acquire: async () => ({ sandbox: worker }) } as any,
            );
            expect(
                await service.scope({ ...scan, contextProfile: 'dev' }),
            ).toEqual([]);
            const linked = await service.prepare(
                scan,
                await service.scope(scan),
            );
            const report = await service.compare(scan, api as any, linked);
            expect(getCloneParams).toHaveBeenCalledTimes(1);
            expect(getCloneParams.mock.calls[0]).toEqual([
                expect.objectContaining({
                    repository: expect.objectContaining({ id: 'worker' }),
                }),
                'GITHUB',
            ]);
            expect(worker.cleanup).toHaveBeenCalledTimes(1);
            expect(report).toMatchObject({
                partial: true,
                repositoriesReviewed: 1,
                serviceLinks: [
                    {
                        kind: 'OpenAPI',
                        from: {
                            file: 'api.yaml',
                            repository: { revision: api.revision },
                        },
                        to: {
                            file: 'api.yaml',
                            repository: { revision: worker.revision },
                        },
                    },
                ],
                findings: !rabbit
                    ? []
                    : [
                          {
                              missing: ['tenantId'],
                              publisher: {
                                  repository: {
                                      revision: api.revision,
                                      fullName: 'org/api',
                                  },
                                  file: 'service.ts',
                                  line: 4,
                              },
                              subscriber: {
                                  repository: {
                                      revision: worker.revision,
                                      fullName: 'org/worker',
                                  },
                                  file: 'service.ts',
                                  line: 4,
                              },
                          },
                      ],
            });
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    },
);

describe('refCandidates', () => {
    it('tries a bare name as a branch, then as a tag', () => {
        expect(refCandidates('v1.2')).toEqual([
            { branch: 'v1.2' },
            { branch: 'v1.2', checkoutSha: 'refs/tags/v1.2' },
        ]);
    });

    it('takes a full ref or a commit as given', () => {
        const sha = 'a'.repeat(40);
        expect(refCandidates('refs/heads/main')).toEqual([{ branch: 'main' }]);
        expect(refCandidates('refs/tags/v1.2')).toEqual([
            { branch: 'refs/tags/v1.2', checkoutSha: 'refs/tags/v1.2' },
        ]);
        expect(refCandidates(sha)).toEqual([{ branch: sha, checkoutSha: sha }]);
    });
});
