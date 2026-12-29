import { decideScope, filesOfOtherEnvironments, InvalidEnvironmentScopeError, parseEnvironmentScope, scopeOf } from '../domain/environment-scope';

const diff = (files: Array<{ path: string; patch?: string; previousPath?: string }>, truncated = false, removedFiles?: string[]) => ({
    files,
    truncated,
    ...(removedFiles ? { removedFiles } : {}),
});

describe('decideScope', () => {
    it('an environment without a scope is for every PR', () => {
        expect(decideScope(null, diff([{ path: 'docs/a.md' }]))).toEqual({ inScope: true, reason: 'no_scope' });
    });

    it('a monorepo app: a path under its globs needs it, another app does not', () => {
        const legacy = { paths: ['legacy/app/**'] };
        expect(decideScope(legacy, diff([{ path: 'legacy/app/dashboard/src/a.vue' }]))).toEqual({ inScope: true, reason: 'path', detail: 'legacy/app/dashboard/src/a.vue' });
        expect(decideScope(legacy, diff([{ path: 'apps/backend/ads/index.ts' }]))).toEqual({ inScope: false });
    });

    it('a rename out of the app still needs it (the old path counts), and so does a removed file', () => {
        const backend = { paths: ['apps/backend/**'] };
        expect(decideScope(backend, diff([{ path: 'packages/x/a.ts', previousPath: 'apps/backend/ads/a.ts' }])).inScope).toBe(true);
        expect(decideScope(backend, diff([{ path: 'README.md' }], false, ['apps/backend/ads/old.ts'])).inScope).toBe(true);
    });

    it('ignored files decide nothing, for paths or mentions', () => {
        const scope = { paths: ['apps/**'], ignore: ['**/*.md'], diffMentions: ['API_CLOUD_MODE'] };
        expect(decideScope(scope, diff([{ path: 'apps/api/README.md', patch: '+set API_CLOUD_MODE' }]))).toEqual({ inScope: false });
    });

    it('one product in two shapes: a changed line naming the mode needs the self-hosted environment, wherever it is', () => {
        const selfHosted = { paths: ['**/*selfhosted*', 'libs/ee/license/**'], diffMentions: ['isSelfHosted', 'API_CLOUD_MODE'] };
        const patch = '@@ -1,2 +1,3 @@\n const a = 1;\n+if (isSelfHosted) return;\n';
        expect(decideScope(selfHosted, diff([{ path: 'apps/api/src/auth.ts', patch }]))).toEqual({ inScope: true, reason: 'mention', detail: 'apps/api/src/auth.ts: isSelfHosted' });
        // A removed line counts too: dropping the check changes the self-hosted behavior.
        expect(decideScope(selfHosted, diff([{ path: 'a.ts', patch: '-  if (API_CLOUD_MODE) x();' }])).inScope).toBe(true);
        // A context line, a longer identifier or a file header is not a mention.
        expect(decideScope(selfHosted, diff([{ path: 'a.ts', patch: ' if (isSelfHosted) x();\n+const isSelfHostedLegacy = 1;\n+++ b/isSelfHosted.ts' }]))).toEqual({ inScope: false });
    });

    it('a diff the product cut needs the environment when the kept files miss it: never cover less than the PR changed', () => {
        expect(decideScope({ paths: ['apps/backend/**'] }, diff([{ path: 'legacy/app/a.ts' }], true))).toEqual({ inScope: true, reason: 'diff_cut' });
    });
});

describe('parseEnvironmentScope', () => {
    it('normalizes and keeps only what was sent', () => {
        expect(parseEnvironmentScope({ paths: [' legacy/app/** ', 'legacy/app/**'] })).toEqual({ paths: ['legacy/app/**'] });
        expect(parseEnvironmentScope({ paths: [], diffMentions: ['isSelfHosted'] })).toEqual({ paths: [], diffMentions: ['isSelfHosted'] });
        expect(parseEnvironmentScope(null)).toBeNull();
    });

    it.each([
        [{}, 'paths or diffMentions'],
        [{ paths: ['/abs/**'] }, 'repository-relative'],
        [{ paths: ['../x/**'] }, 'repository-relative'],
        [{ paths: ['a/**'], diffMentions: ['a b'] }, 'not a word'],
        [{ paths: ['a/**'], other: 1 }, 'not a scope field'],
        [{ paths: Array.from({ length: 51 }, (_, i) => `a${i}/**`) }, 'at most 50'],
        ['legacy/**', 'or null'],
    ])('refuses %j', (value, message) => {
        expect(() => parseEnvironmentScope(value)).toThrow(InvalidEnvironmentScopeError);
        expect(() => parseEnvironmentScope(value)).toThrow(message);
    });

    it('a stored scope a later version cannot read is no scope, never "no PR"', () => {
        expect(scopeOf({ paths: 'x' })).toBeNull();
        expect(scopeOf(undefined)).toBeNull();
    });

    it('a stored scope that breaks the reader with anything but a scope error is not hidden as no scope', () => {
        const stored = Object.defineProperty({}, 'paths', {
            enumerable: true,
            get: () => {
                throw new TypeError('reader broke');
            },
        });
        expect(() => scopeOf(stored)).toThrow(TypeError);
    });
});

describe('filesOfOtherEnvironments', () => {
    const waiter = { paths: ['apps/waiter/**', 'packages/shared/**'], ignore: ['**/*.md'], diffMentions: ['TABLE_MODE'] };
    const owner = { name: 'owner', scope: { paths: ['apps/owner/**', 'packages/shared/**'], ignore: ['**/*.md'] } };

    it('a file outside the scope and inside another one is that environment\'s', () => {
        expect(filesOfOtherEnvironments(waiter, [owner], [{ path: 'apps/waiter/a.ts' }, { path: 'apps/owner/b.ts' }])).toEqual([{ path: 'apps/owner/b.ts', environment: 'owner' }]);
    });

    it('a file both name, one no environment names and one the other ignores stay this one\'s', () => {
        expect(filesOfOtherEnvironments(waiter, [owner], [{ path: 'packages/shared/x.ts' }, { path: 'infra/deploy.ts' }, { path: 'apps/owner/notes.md' }])).toEqual([]);
    });

    it('a changed line naming a word of the scope makes the file this one\'s, wherever it is', () => {
        expect(filesOfOtherEnvironments(waiter, [owner], [{ path: 'apps/owner/b.ts', patch: '@@ -1 +1 @@\n+if (TABLE_MODE) go();' }])).toEqual([]);
    });

    it('a file moved out of the scope stays this one\'s: its old path was here', () => {
        expect(filesOfOtherEnvironments(waiter, [owner], [{ path: 'apps/owner/b.ts', previousPath: 'apps/waiter/b.ts' }])).toEqual([]);
    });

    it('an environment without a scope is for the whole repository: it leaves nothing, and holds what the others do not', () => {
        expect(filesOfOtherEnvironments(null, [owner], [{ path: 'apps/owner/b.ts' }])).toEqual([]);
        expect(filesOfOtherEnvironments(waiter, [{ name: 'main', scope: null }], [{ path: 'infra/deploy.ts' }])).toEqual([{ path: 'infra/deploy.ts', environment: 'main' }]);
    });
});
