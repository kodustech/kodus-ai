import { readFileSync } from 'fs';
import { join } from 'path';

import { notBootedServiceOf } from '@libs/runtime/run/service-attribution';

import { readComposeServices } from './compose-services.reader';

const target = { organizationId: 'o', teamId: 't', repositoryId: 'r', repositoryName: 'acme/shop', sha: 'a'.repeat(40) };
const recipe = (files: string) => `version: 1\nservices:\n  compose:\n    files: [${files}]\n    public: api\n  expose:\n    - { service: api, port: 3000, kind: http }\n`;
const gitOf = (files: Record<string, string>) => ({ readFileAtCommit: jest.fn(async ({ path }: { path: string }) => files[path] ?? null) });

describe('readComposeServices', () => {
    it('reads the compose files the recipe names, merged', async () => {
        const git = gitOf({ 'dc.yml': 'services:\n  api:\n    build: ./apps/api\n  web:\n    profiles: [off]\n    build: ./apps/web\n', '.kodus/c.yml': 'services:\n  api:\n    environment: {A: b}\n' });
        const out = await readComposeServices(git as any, target, recipe('dc.yml, .kodus/c.yml'), () => undefined);
        expect(out).toEqual([{ name: 'api', sourceRoots: ['apps/api'] }, { name: 'web', sourceRoots: ['apps/web'] }]);
    });

    it('is undefined, never an error, when a named file is missing, the recipe is absent or Git throws', async () => {
        expect(await readComposeServices(gitOf({}) as any, target, recipe('dc.yml'), () => undefined)).toBeUndefined();
        expect(await readComposeServices(gitOf({}) as any, target, null, () => undefined)).toBeUndefined();
        const onError = jest.fn();
        expect(await readComposeServices({ readFileAtCommit: async () => { throw new Error('boom'); } } as any, target, recipe('dc.yml'), onError)).toBeUndefined();
        expect(onError).toHaveBeenCalledTimes(1);
        const unparsable = jest.fn();
        expect(await readComposeServices({ readFileAtCommit: async () => 'services: [unclosed' } as any, target, recipe('dc.yml'), unparsable)).toBeUndefined();
        expect(unparsable).toHaveBeenCalledTimes(1);
    });

    it("reads this repository's own Runtime recipe, whose overlay uses compose's !override and !reset tags", async () => {
        const root = join(__dirname, '../../../..');
        const git = { readFileAtCommit: jest.fn(async ({ path }: { path: string }) => readFileSync(join(root, path), 'utf8')) };
        const onError = jest.fn();
        const services = await readComposeServices(git as any, target, readFileSync(join(root, '.kodus/workspace.runtime.yaml'), 'utf8'), onError);
        expect(onError).not.toHaveBeenCalled();
        expect(services?.map((s) => s.name)).toEqual(expect.arrayContaining(['kodus-api', 'worker', 'webhooks', 'web']));
        const booted = ['kodus-api', 'worker', 'webhooks', 'rabbitmq', 'db_postgres', 'db_mongodb', 'preview-env'];
        // The web app is switched off by the overlay: its files are the service's, not the planner's.
        expect(notBootedServiceOf('apps/web/src/app/page.tsx', services!, booted)).toBe('web');
        // web mounts ./libs in dev, but the booted API builds libs too: no claim.
        expect(notBootedServiceOf('libs/runtime/run/run-report.ts', services!, booted)).toBeUndefined();
        expect(notBootedServiceOf('docker/Dockerfile', services!, booted)).toBeUndefined();
    });
});
