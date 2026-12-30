import { execFileSync, execSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LinkedRepositories, refCandidates } from './linked-repositories';
import { SecurityScanRecord } from '../domain/security-scan.types';
import { DataManifestRecorder } from '../domain/data-manifest';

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
const checkout = (
    root: string,
    name: string,
    source: string,
    // `e2b`: a non-zero exit throws, as E2B's commands.run does.
    { declared = true, e2b = false } = {},
) => {
    const path = join(root, name);
    const git = (...args: string[]) =>
        execFileSync('git', ['-C', path, ...args], { encoding: 'utf8' }).trim();
    execFileSync('git', ['init', '-q', path]);
    writeFileSync(join(path, 'service.ts'), source);
    if (declared)
        writeFileSync(
            join(path, 'api.yaml'),
            'openapi: 3.1.0\ninfo: { title: Orders, version: "1" }\npaths: {}',
        );
    git('add', ...(declared ? ['service.ts', 'api.yaml'] : ['service.ts']));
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
                if (e2b)
                    throw Object.assign(
                        new Error('exit status ' + error.status),
                        {
                            exitCode: error.status,
                            stdout: '',
                            stderr: '',
                        },
                    );
                return { stdout: '', exitCode: error.status };
            }
        },
        cleanup: jest.fn(),
    };
};

function service(
    worker: { cleanup: jest.Mock },
    {
        ids = ['revoked', 'worker'],
        acquire = async (..._args: any[]): Promise<any> => ({
            sandbox: worker,
        }),
    } = {},
) {
    const getCloneParams = jest.fn(async (args: any, _platform?: unknown) => ({
        url: 'https://example.test/' + args.repository.fullName,
        auth: { token: 'worker-token' },
    }));
    const linked = new LinkedRepositories(
        {
            findOne: async () => ({
                toObject: () => ({ uuid: 'owner' }),
            }),
        } as any,
        {
            getRepositoryScope: async ({ action }) =>
                action === 'create'
                    ? ['api']
                    : ['api', ...ids.filter((id) => id !== 'revoked')],
        } as any,
        {
            repositoryScope: async (_org, ids: string[]) => ids.map(key),
        } as any,
        {
            findByKey: async () => ({
                configValue: {
                    configs: {
                        linkedRepositories: ids.map((id) => ({
                            repository: 'org/' + id,
                            ...(id === 'worker' && {
                                instructions: 'Consumes the orders API',
                            }),
                        })),
                    },
                },
            }),
        } as any,
        {
            findByOrganizationAndConfigKey: async () => [
                {
                    team: { uuid: 'team' },
                    integration: { uuid: 'conn', platform: 'GITHUB' },
                    configValue: ids.map((id) => ({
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
        { acquire } as any,
    );
    return { linked, getCloneParams };
}

it('matches HTTP documents across authorized checkouts and marks revoked links partial', async () => {
    const root = mkdtempSync(join(tmpdir(), 'linked-repositories-'));
    try {
        const api = checkout(root, 'api', '');
        const worker = checkout(root, 'worker', '');
        const { linked, getCloneParams } = service(worker);
        expect(await linked.scope({ ...scan, contextProfile: 'dev' })).toEqual(
            [],
        );
        const snapshots = await linked.prepare(scan, await linked.scope(scan));
        const report = await linked.compare(scan, api as any, snapshots);
        expect(getCloneParams).toHaveBeenCalledTimes(1);
        expect(getCloneParams.mock.calls[0]).toEqual([
            expect.objectContaining({
                repository: expect.objectContaining({ id: 'worker' }),
            }),
            'GITHUB',
        ]);
        expect(worker.cleanup).toHaveBeenCalledTimes(1);
        expect(report).toEqual({
            partial: true,
            repositoriesReviewed: 1,
            serviceLinks: [
                expect.objectContaining({
                    kind: 'OpenAPI',
                    from: expect.objectContaining({
                        file: 'api.yaml',
                        repository: expect.objectContaining({
                            revision: api.revision,
                        }),
                    }),
                    to: expect.objectContaining({
                        file: 'api.yaml',
                        repository: expect.objectContaining({
                            revision: worker.revision,
                        }),
                    }),
                }),
            ],
        });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

it('counts a linked repository with no declared interface as reviewed when the sandbox throws on exit 1', async () => {
    const root = mkdtempSync(join(tmpdir(), 'linked-repositories-'));
    try {
        const api = checkout(root, 'api', '');
        const worker = checkout(root, 'worker', '', {
            declared: false,
            e2b: true,
        });
        const { linked } = service(worker);
        const snapshots = await linked.prepare(scan, await linked.scope(scan));
        const report = await linked.compare(scan, api as any, snapshots);
        expect(report).toEqual(
            expect.objectContaining({
                repositoriesReviewed: 1,
                serviceLinks: [],
            }),
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

it('lets the auditors read only the linked repositories the owner may, at the verified clone URL', async () => {
    const { linked } = service({ cleanup: jest.fn() });
    const access = await linked.access(scan, await linked.scope(scan), {
        repoDir: '/home/user/repo',
    } as any);
    expect(access?.list()).toEqual([
        {
            repository: 'org/worker',
            instructions: 'Consumes the orders API',
            preferredRef: 'main',
            status: 'pending',
        },
    ]);
    expect((await access?.ensureCloned('org/revoked'))?.ok).toBe(false);
});

it('reads up to ten linked repositories, three at a time, in the order they are linked', async () => {
    const root = mkdtempSync(join(tmpdir(), 'linked-repositories-'));
    try {
        const ids = Array.from({ length: 12 }, (_, i) => 'svc-' + i);
        const worker = checkout(root, 'worker', '');
        let open = 0;
        let most = 0;
        const { linked } = service(worker, {
            ids,
            acquire: async (_key, _use, _ttl, clone) => {
                most = Math.max(most, ++open);
                const at = Number(/svc-(\d+)/.exec(clone.cloneUrl)?.[1]);
                // The first ones are the slowest to clone.
                await new Promise((r) => setTimeout(r, (10 - at) * 5));
                return {
                    sandbox: {
                        ...worker,
                        cleanup: jest.fn(async () => {
                            open--;
                        }),
                    },
                };
            },
        });
        const scope = await linked.scope(scan);

        const access = await linked.access(scan, scope, {
            repoDir: '/home/user/repo',
        } as any);
        const ten = ids.slice(0, 10).map((id) => 'org/' + id);
        expect(access?.list().map((l) => l.repository)).toEqual(ten);

        const prepared = await linked.prepare(scan, scope);
        expect(
            prepared.snapshots.map(
                (s) => s.declarations[0].file.repository.fullName,
            ),
        ).toEqual(ten);
        expect(most).toBe(3);
        // Two were left out, and the report says it is partial.
        expect(prepared.partial).toBe(true);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

it('gives the auditors nothing when no linked repository resolves', async () => {
    const { linked } = service({ cleanup: jest.fn() });
    expect(await linked.access(scan, [], { repoDir: '/r' } as any)).toBe(
        undefined,
    );
});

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

it('leaves a credential file out of the contract read, and records what it read by repository', async () => {
    const root = mkdtempSync(join(tmpdir(), 'linked-repositories-'));
    try {
        const api = checkout(root, 'api', '');
        const worker = checkout(root, 'worker', '');
        // A file that declares an interface in the shape the search looks for,
        // under a name that holds credentials.
        writeFileSync(
            join(worker.repoDir, 'ops-service-account.json'),
            '{"openapi": "3.1.0", "private_key": "sentinel-token-9f3a"}',
        );
        execFileSync('git', ['-C', worker.repoDir, 'add', '-A']);
        execFileSync('git', [
            '-C',
            worker.repoDir,
            '-c',
            'user.name=Contract Test',
            '-c',
            'user.email=test@example.test',
            '-c',
            'commit.gpgsign=false',
            'commit',
            '-qm',
            'more',
        ]);
        const runs: string[] = [];
        const spy = {
            ...worker,
            run: async (command: string) => {
                runs.push(command);
                return worker.run(command);
            },
        };
        const { linked } = service(spy as any);
        const recorder = new DataManifestRecorder();
        const snapshots = await linked.prepare(
            scan,
            await linked.scope(scan),
            undefined,
            recorder,
        );
        await linked.compare(scan, api as any, snapshots, undefined, recorder);
        // The blob of the credential file was never asked for.
        expect(runs.some((c) => c.includes('ops-service-account.json'))).toBe(
            false,
        );
        const manifest = recorder.snapshot();
        expect(manifest.refused).toEqual([
            { path: 'ops-service-account.json', repo: 'org/worker', count: 1 },
        ]);
        expect(manifest.paths.find((p) => p.repo === 'org/worker')?.path).toBe(
            'api.yaml',
        );
        expect(JSON.stringify(manifest)).not.toContain('sentinel-token-9f3a');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

it("holds a scan of the cloud accounts to who still manages the team's cloud connections", async () => {
    const { linked } = service({ cleanup: jest.fn() });
    const cloudScan = {
        ...scan,
        contextProfile: 'c_' + 'a'.repeat(32),
        repository: { id: 'cloud-team', platform: 'cloud', host: 'cloud' },
    } as any;
    const check = jest.fn(async () => false);
    (linked as any).authorization.check = check;
    // Nothing in scope: the job refuses to run it.
    expect(await linked.scope(cloudScan)).toEqual([]);
    expect(check).toHaveBeenCalledWith(
        expect.objectContaining({
            action: 'manage',
            resource: 'plugin_settings',
        }),
    );
    check.mockResolvedValue(true);
    expect(await linked.scope(cloudScan)).toBeUndefined();
});
