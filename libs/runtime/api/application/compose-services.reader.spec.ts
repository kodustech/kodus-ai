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
});
