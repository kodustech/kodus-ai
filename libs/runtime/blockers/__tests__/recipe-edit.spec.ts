import { applyRecipeChange } from '../recipe-edit';

const RECIPE = `# How Kody boots this repo
version: 1
services:
  compose:
    files: [docker-compose.yml]
    public: web   # the ready check
    health: /health
  expose:
    - { service: web, port: 3000, kind: http }
data:
  migrate: npm run migrate
`;

describe('applyRecipeChange', () => {
    it('adds an env block under services.compose and keeps every comment', () => {
        const r = applyRecipeChange(RECIPE, {
            path: ['env', 'STRIPE_KEY'],
            value: 'kodus-test-value',
        });
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.text).toContain('# How Kody boots this repo');
        expect(r.text).toContain('public: web   # the ready check');
        expect(r.text).toContain('    env:\n      STRIPE_KEY: "kodus-test-value"\n  expose:');
        expect(r.diff).toContain('+    env:');
        expect(r.diff).toContain('+      STRIPE_KEY: "kodus-test-value"');
        expect(r.diff.split('\n').filter((l) => l.startsWith('-') && !l.startsWith('---'))).toEqual([]);
    });

    it('adds to an existing env block, and replaces a key already there', () => {
        const withEnv = RECIPE.replace('    health: /health\n', '    health: /health\n    env:\n      A: "1"\n');
        const added = applyRecipeChange(withEnv, {
            path: ['env', 'B'],
            value: 'kodus-test-value',
        });
        expect(added.ok && added.text).toContain('      A: "1"\n      B: "kodus-test-value"\n');
        const replaced = applyRecipeChange(withEnv, {
            path: ['env', 'A'],
            value: 'kodus-test-value',
        });
        expect(replaced.ok && replaced.text).toContain('      A: "kodus-test-value"\n  expose:');
    });

    it('sets health_timeout, adding or replacing it', () => {
        const r = applyRecipeChange(RECIPE, {
            path: ['health_timeout'],
            value: '180s',
        });
        expect(r.ok && r.text).toContain('    health: /health\n    health_timeout: 180s\n');
        const again = r.ok
            ? applyRecipeChange(r.text, {
                  path: ['health_timeout'],
                  value: '240s',
              })
            : r;
        expect(again.ok && again.text).toContain('health_timeout: 240s');
        expect(again.ok && again.text.match(/health_timeout/g)?.length).toBe(1);
    });

    it('refuses what it cannot edit by hand, instead of rewriting the file', () => {
        expect(applyRecipeChange('version: 1\nservices: { compose: { public: web } }\n', { path: ['env', 'A'], value: 'x' })).toMatchObject({ ok: false });
        expect(
            applyRecipeChange('version: 1\n', {
                path: ['env', 'A'],
                value: 'x',
            }),
        ).toMatchObject({ ok: false });
        expect(applyRecipeChange('version: [', { path: ['env', 'A'], value: 'x' })).toMatchObject({ ok: false });
    });

    it('quotes the value so YAML never reads it as something else', () => {
        const r = applyRecipeChange(RECIPE, {
            path: ['env', 'FLAG'],
            value: 'yes: no #x',
        });
        expect(r.ok).toBe(true);
    });

    describe('add_expose', () => {
        const change = { path: ['expose'] as ['expose'], value: { service: 'dashboard', port: 8080, kind: 'http' as const } };

        it('appends one entry to services.expose and keeps every comment', () => {
            const r = applyRecipeChange(RECIPE, change);
            expect(r.ok).toBe(true);
            if (!r.ok) return;
            expect(r.text).toContain('# How Kody boots this repo');
            expect(r.text).toContain('    public: web   # the ready check');
            expect(r.text).toContain('    - { service: web, port: 3000, kind: http }\n    - { service: dashboard, port: 8080, kind: http }\ndata:');
            expect(r.diff).toContain('+    - { service: dashboard, port: 8080, kind: http }');
            expect(r.diff.split('\n').filter((l) => l.startsWith('-') && !l.startsWith('---'))).toEqual([]);
        });

        it('creates services.expose when the recipe has none', () => {
            const bare = 'version: 1\nservices:\n  compose:\n    public: web\n';
            const r = applyRecipeChange(bare, change);
            expect(r.ok && r.text).toBe('version: 1\nservices:\n  compose:\n    public: web\n  expose:\n    - { service: dashboard, port: 8080, kind: http }\n');
        });

        it('leaves the text alone when the service and port are already exposed', () => {
            const exposed = RECIPE.replace('port: 3000', 'port: 8080').replace('service: web,', 'service: dashboard,');
            const again = applyRecipeChange(exposed, change);
            expect(again).toMatchObject({ ok: true, text: exposed, diff: '' });
        });

        it('refuses past the 32 entries the recipe allows, and a flow list it cannot edit by hand', () => {
            const many = Array.from({ length: 32 }, (_, i) => `    - { service: s${i}, port: ${3000 + i}, kind: http }`).join('\n');
            const full = `version: 1\nservices:\n  compose:\n    public: s0\n  expose:\n${many}\n`;
            expect(applyRecipeChange(full, change)).toMatchObject({ ok: false });
            const flow = 'version: 1\nservices:\n  compose:\n    public: web\n  expose: [{ service: web, port: 3000, kind: http }]\n';
            expect(applyRecipeChange(flow, change)).toMatchObject({ ok: false });
        });
    });
});
