import { composeServiceRoots } from './recipe-inference';
import { notBootedServiceOf, SetupServicesSchema, type SetupService } from './service-attribution';

const services: SetupService[] = [
    { name: 'api', sourceRoots: ['apps/api'] },
    { name: 'web', sourceRoots: ['apps/web'] },
    { name: 'worker', sourceRoots: ['apps/worker'] },
    { name: 'web-docs', sourceRoots: ['apps/web/docs'] },
    { name: 'shared-a', sourceRoots: ['libs/shared'] },
    { name: 'shared-b', sourceRoots: ['libs/shared'] },
];

describe('notBootedServiceOf', () => {
    it('names the service a file belongs to when that service did not boot', () => {
        expect(notBootedServiceOf('apps/web/src/x.tsx', services, ['api', 'worker'])).toBe('web');
    });

    it('says nothing when the service booted', () => {
        expect(notBootedServiceOf('apps/web/src/x.tsx', services, ['api', 'web'])).toBeUndefined();
    });

    it('lets the longest root win', () => {
        expect(notBootedServiceOf('apps/web/docs/a.md', services, ['web'])).toBe('web-docs');
        expect(notBootedServiceOf('apps/web/docs/a.md', services, ['web-docs'])).toBeUndefined();
    });

    it('does not match a sibling directory that merely shares a prefix', () => {
        expect(notBootedServiceOf('apps/website/x.ts', services, [])).toBeUndefined();
    });

    it('makes no claim when a booted service shares the best root', () => {
        expect(notBootedServiceOf('libs/shared/x.ts', services, ['shared-b'])).toBeUndefined();
    });

    it('never attributes a file to a root context', () => {
        const all = composeServiceRoots([{ path: 'compose.yml', text: 'services:\n  app:\n    build: .\n  web:\n    build: { context: ., dockerfile: Dockerfile }\n' }])!;
        expect(all).toEqual([{ name: 'app', sourceRoots: [] }, { name: 'web', sourceRoots: [] }]);
        expect(notBootedServiceOf('README.md', all, [])).toBeUndefined();
    });
});

describe('composeServiceRoots', () => {
    const compose = `
services:
  api:
    build: { context: ./apps/api }
  web:
    profiles: [off]
    build: { context: ., dockerfile: apps/web/Dockerfile }
    volumes:
      - ./apps/web/src:/app/src
      - web_modules:/app/node_modules
      - /etc:/etc
  docs:
    build: ../outside
  db:
    image: postgres:16
`;

    it('lists every service, profiled or not, with repo-relative roots', () => {
        expect(composeServiceRoots([{ path: 'docker-compose.dev.yml', text: compose }])).toEqual([
            { name: 'api', sourceRoots: ['apps/api'] },
            { name: 'web', sourceRoots: ['apps/web', 'apps/web/src'] },
            { name: 'docs', sourceRoots: [] },
            { name: 'db', sourceRoots: [] },
        ]);
    });

    it('lets a later file override a service build and union its mounts', () => {
        const override = 'services:\n  api:\n    build: ./services/api\n';
        const roots = composeServiceRoots([{ path: 'a.yml', text: compose }, { path: 'b.yml', text: override }])!;
        expect(roots.find((s) => s.name === 'api')!.sourceRoots).toEqual(['services/api']);
    });

    it('keeps a mount outside the build that another service builds, so a booted service that runs it blocks the claim', () => {
        const text = 'services:\n  api:\n    build: ./apps/api\n    volumes: ["./libs:/app/libs", "./tools:/app/tools"]\n  libs:\n    build: ./libs\n';
        const roots = composeServiceRoots([{ path: 'compose.yml', text }])!;
        expect(roots).toEqual([
            { name: 'api', sourceRoots: ['apps/api', 'libs'] },
            { name: 'libs', sourceRoots: ['libs'] },
        ]);
        expect(notBootedServiceOf('libs/x.ts', roots, ['api'])).toBeUndefined();
    });

    it('keeps every mount of a service built from the repository root, whatever folder its Dockerfile is in', () => {
        const text = [
            'services:',
            '  api:',
            '    build: { context: ., dockerfile: docker/Dockerfile.api }',
            '    volumes: ["./apps/api:/app/apps/api"]',
            '  web:',
            '    build: { context: ., dockerfile: docker/Dockerfile.web }',
            '    profiles: [off]',
            '    volumes: ["./apps/web:/app/apps/web", "./libs:/app/libs"]',
            '',
        ].join('\n');
        const roots = composeServiceRoots([{ path: 'compose.yml', text }])!;
        // The repository root builds everything: the Dockerfile's folder is no build directory to keep mounts under.
        expect(roots.find((s) => s.name === 'web')!.sourceRoots).toEqual(['apps/web', 'docker', 'libs']);
        expect(notBootedServiceOf('apps/web/x.tsx', roots, ['api'])).toBe('web');
    });

    it('keeps the earlier build context when a later file gives build without one, as Compose merges build key by key', () => {
        const base = [
            'services:',
            '  api:',
            '    build: ./apps/api',
            '    volumes: ["./libs:/app/libs"]',
            '  web:',
            '    build: { context: ./apps/web }',
            '    profiles: [off]',
            '    volumes: ["./libs:/app/libs"]',
            '',
        ].join('\n');
        const alone = composeServiceRoots([{ path: 'docker-compose.yml', text: base }])!;
        for (const overlay of ['services:\n  web:\n    build: { target: dev }\n', 'services:\n  web:\n    build: { args: [MODE=dev] }\n']) {
            const roots = composeServiceRoots([
                { path: 'docker-compose.yml', text: base },
                { path: 'overlay.yml', text: overlay },
            ])!;
            expect(roots).toEqual(alone);
            expect(roots.find((s) => s.name === 'web')!.sourceRoots).toEqual(['apps/web']);
            // libs is a dev mount of both, built by neither: a change there is not the switched-off web's alone.
            expect(notBootedServiceOf('libs/x.ts', roots, ['api'])).toBeUndefined();
        }
    });

    it('resolves a later Dockerfile against the earlier context, and drops the context only on a later context or reset', () => {
        const base = 'services:\n  web:\n    build: { context: ./apps/web }\n    volumes: ["./libs:/app/libs", "./apps/web/src:/app/src"]\n';
        const rootsWith = (overlay: string) =>
            composeServiceRoots([
                { path: 'docker-compose.yml', text: base },
                { path: 'overlay.yml', text: overlay },
            ])!.find((s) => s.name === 'web')!.sourceRoots;
        expect(rootsWith('services:\n  web:\n    build: { dockerfile: docker/Dockerfile.dev }\n')).toEqual(['apps/web', 'apps/web/docker', 'apps/web/src']);
        expect(rootsWith('services:\n  web:\n    build: { context: . }\n')).toEqual(['apps/web/src', 'libs']);
        expect(rootsWith('services:\n  web:\n    build: !reset null\n')).toEqual(['apps/web/src', 'libs']);
    });

    it('drops the earlier Dockerfile when a later file replaces build whole with !override, as Compose does', () => {
        const base = 'services:\n  web:\n    build: { context: ., dockerfile: apps/web/Dockerfile }\n';
        const rootsWith = (overlay: string) =>
            composeServiceRoots([
                { path: 'docker-compose.yml', text: base },
                { path: 'overlay.yml', text: overlay },
            ])!.find((s) => s.name === 'web')!.sourceRoots;
        expect(rootsWith('services:\n  web:\n    build: !override { context: ./apps/admin }\n')).toEqual(['apps/admin']);
        expect(rootsWith('services:\n  web:\n    build: !override ./apps/admin\n')).toEqual(['apps/admin']);
        expect(rootsWith('services:\n  web: !override\n    build: { context: ./apps/admin }\n')).toEqual(['apps/admin']);
        // Without the tag Compose merges build key by key, so the earlier Dockerfile stays, resolved from the new context.
        expect(rootsWith('services:\n  web:\n    build: { context: ./apps/admin }\n')).toEqual(['apps/admin', 'apps/admin/apps/web']);
    });

    it('throws on a file it cannot parse (the reader logs it), and the output always passes the stored schema', () => {
        expect(() => composeServiceRoots([{ path: 'a.yml', text: 'services: [' }])).toThrow();
        expect(SetupServicesSchema.safeParse(composeServiceRoots([{ path: 'a.yml', text: compose }])).success).toBe(true);
    });
});

describe('the serving setup keeps the services', () => {
    it('carries them through servingBoot and servingSetup while a replacement is pending', () => {
        const { servingBoot, servingSetup } = jest.requireActual('./environment-setup');
        const active = { environmentId: 'e', organizationId: 'o', repositoryId: 'r', key: 'k1', state: 'active', steps: [], blockers: [], services, requestedAt: 't', updatedAt: 't' };
        const pending = { ...active, key: 'k2', state: 'setting_up', services: undefined, serving: servingBoot(active) };
        expect(servingSetup(pending).services).toEqual(services);
    });
});
