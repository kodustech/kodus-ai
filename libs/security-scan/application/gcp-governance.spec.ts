import { cloudConfig, modulesOf } from '../domain/cloud-connection';
import { googleStorageTemplate } from './google-storage-template';
import { readAccount } from './cloud-account';
import { checkModules } from './cloud-modules';
import { withoutPeople } from './application-context';

const id = 'c_' + 'b'.repeat(32);
const config = (modules?: Record<string, boolean>) =>
    cloudConfig.parse({
        provider: 'gcp',
        name: 'Prod',
        projectId: 'acme-prod',
        projectNumber: '123456789',
        audience:
            '//iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/kodus-x/providers/kodus',
        buckets: [],
        ...(modules ? { modules } : {}),
    });
const profile = (modules: Record<string, boolean>) =>
    ({ ...config(modules), id, issueAssertion: async () => 'jwt' }) as never;

type Handler = (init?: RequestInit) => { status?: number; body: unknown };
function mockGoogle(routes: Record<string, Handler>) {
    const calls: { url: string; scope?: string }[] = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation((async (
        input: string,
        init?: RequestInit,
    ) => {
        const url = String(input);
        if (url === 'https://sts.googleapis.com/v1/token') {
            calls.push({
                url,
                scope: JSON.parse(String(init?.body)).scope,
            });
            return new Response(JSON.stringify({ access_token: 'tok' }));
        }
        calls.push({ url });
        const key = Object.keys(routes).find((k) => url.includes(k));
        const { status = 200, body } = key
            ? routes[key](init)
            : { status: 403, body: { error: { message: 'denied' } } };
        return new Response(JSON.stringify(body), { status });
    }) as never);
    return calls;
}
afterEach(() => jest.restoreAllMocks());

const days = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
const granted: Record<string, Handler> = {
    ':getIamPolicy': () => ({
        body: {
            bindings: [
                {
                    role: 'roles/editor',
                    members: [
                        'serviceAccount:123456789-compute@developer.gserviceaccount.com',
                        'user:alice@acme.dev',
                    ],
                },
                { role: 'roles/storage.objectViewer', members: ['allUsers'] },
                { role: 'roles/viewer', members: ['user:bob@acme.dev'] },
            ],
        },
    }),
    '/serviceAccounts?': () => ({
        body: { accounts: [{ email: 'ci@acme-prod.iam.gserviceaccount.com' }] },
    }),
    '/keys?keyTypes=USER_MANAGED': () => ({
        body: {
            keys: [
                { name: 'k1', validAfterTime: days(200) },
                { name: 'k2', validAfterTime: days(5) },
            ],
        },
    }),
    '/global/firewalls': () => ({
        body: {
            items: [
                {
                    name: 'allow-ssh',
                    direction: 'INGRESS',
                    sourceRanges: ['0.0.0.0/0'],
                    allowed: [{ IPProtocol: 'tcp', ports: ['20-25'] }],
                },
                {
                    name: 'allow-web',
                    direction: 'INGRESS',
                    sourceRanges: ['0.0.0.0/0'],
                    allowed: [{ IPProtocol: 'tcp', ports: ['443'] }],
                },
                {
                    name: 'internal-all',
                    direction: 'INGRESS',
                    sourceRanges: ['10.0.0.0/8'],
                    allowed: [{ IPProtocol: 'all' }],
                },
                {
                    name: 'old-open',
                    disabled: true,
                    direction: 'INGRESS',
                    sourceRanges: ['0.0.0.0/0'],
                    allowed: [{ IPProtocol: 'all' }],
                },
            ],
        },
    }),
};

describe('Google Cloud governance', () => {
    it('is off unless asked for, and then the template grants only list and get', () => {
        expect(modulesOf(config())).not.toContain('governance');
        const off = googleStorageTemplate('p', 'pool', 'https://i', id, 'm', [])
            .resource as any;
        expect(off.google_project_iam_custom_role.governance).toBeUndefined();
        expect(off.google_project_iam_member.governance).toBeUndefined();

        const on = googleStorageTemplate(
            'p',
            'pool',
            'https://i',
            id,
            'm',
            ['data'],
            true,
        ).resource as any;
        const permissions =
            on.google_project_iam_custom_role.governance.permissions;
        expect(permissions).toEqual([
            'resourcemanager.projects.getIamPolicy',
            'iam.serviceAccounts.list',
            'iam.serviceAccountKeys.list',
            'compute.firewalls.list',
        ]);
        expect(
            permissions.filter((p: string) => !/\.(get\w*|list)$/.test(p)),
        ).toEqual([]);
        // Listed buckets keep their own grant; governance is bound on the project.
        expect(on.google_storage_bucket_iam_member.kodus).toBeDefined();
        expect(on.google_project_iam_member.kodus).toBeUndefined();
        expect(on.google_project_iam_member.governance.role).toBe(
            '${google_project_iam_custom_role.governance.id}',
        );
    });

    it('reports bindings to everyone, basic roles, old keys and open admin ports', async () => {
        const calls = mockGoogle(granted);
        const report = await readAccount(profile({ governance: true }));
        expect(report.modules.governance).toBe('read');
        expect(
            report.findings.map((f) => [f.severity, f.title, f.resource]),
        ).toEqual([
            [
                'critical',
                'Project role granted to everyone',
                'roles/storage.objectViewer → allUsers',
            ],
            [
                'critical',
                'Firewall opens SSH or RDP to the internet',
                'allow-ssh',
            ],
            [
                'high',
                'Service account holds a basic role',
                'serviceAccount:123456789-compute@developer.gserviceaccount.com · roles/editor',
            ],
            [
                'high',
                'Service account key older than 90 days',
                'ci@acme-prod.iam.gserviceaccount.com',
            ],
            [
                'medium',
                'Basic role granted to people',
                'user:alice@acme.dev · roles/editor',
            ],
            [
                'medium',
                'Service account has a downloadable key',
                'ci@acme-prod.iam.gserviceaccount.com',
            ],
        ]);
        expect(report.findings.every((f) => f.source === 'Google Cloud')).toBe(
            true,
        );
        // Storage stays on its narrow scope; governance asks for cloud-platform.
        expect(calls.find((c) => c.scope)?.scope).toBe(
            'https://www.googleapis.com/auth/cloud-platform',
        );
    });

    it('reports a refused read as not read and drops what it half read', async () => {
        const { '/global/firewalls': _firewalls, ...rest } = granted;
        mockGoogle(rest);
        const report = await readAccount(profile({ governance: true }));
        expect(report.modules.governance).toBe('denied');
        expect(report.findings).toEqual([]);
    });

    it('reads a project without Compute Engine as having no firewall', async () => {
        mockGoogle({
            ...granted,
            '/global/firewalls': () => ({
                status: 403,
                body: { error: { details: [{ reason: 'SERVICE_DISABLED' }] } },
            }),
        });
        const report = await readAccount(profile({ governance: true }));
        expect(report.modules.governance).toBe('read');
        expect(
            report.findings.some((f) => f.title.startsWith('Firewall')),
        ).toBe(false);
    });

    it('calls nothing on Google Cloud when the module is off', async () => {
        const calls = mockGoogle(granted);
        const report = await readAccount(profile({}));
        expect(report.modules).toEqual({});
        expect(calls).toEqual([]);
    });

    it('is proven by the project IAM policy read when the connection is tested', async () => {
        mockGoogle(granted);
        expect(
            (await checkModules(profile({ governance: true }))).modules
                .governance,
        ).toBe(true);
        jest.restoreAllMocks();
        mockGoogle({});
        expect(
            (await checkModules(profile({ governance: true }))).modules
                .governance,
        ).toBe(false);
    });

    it('keeps people’s addresses out of what agents read', () => {
        expect(withoutPeople('user:alice@acme.dev · roles/editor')).toBe(
            'user:(a person) · roles/editor',
        );
        expect(
            withoutPeople(
                'serviceAccount:ci@acme-prod.iam.gserviceaccount.com',
            ),
        ).toBe('serviceAccount:ci@acme-prod.iam.gserviceaccount.com');
    });
});
