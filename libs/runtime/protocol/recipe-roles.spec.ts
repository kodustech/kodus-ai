import { parseRecipe } from './recipe';

// docs/runtime/probe-roles.md: the `roles:` block. The accepted shape is also pinned for the
// cell by fixtures/recipes/kody-roles.yaml; the cell ignores roles, so the refusals live here.
const roles = (body: string) => `version: 1\nroles:\n${body.replace(/^/gm, '  ')}\n`;
const ADMIN = 'admin:\n  header: X-Admin-Token\n  service: app\n  env: ADMIN_TOKEN';

describe('recipe roles block', () => {
    it('resolves a role onto the recipe, with the optional scheme', () => {
        const r = parseRecipe(roles(`${ADMIN}\nuser:\n  header: Authorization\n  scheme: Bearer\n  service: api\n  env: API_TOKEN`));
        expect(r).toMatchObject({
            ok: true,
            recipe: {
                roles: {
                    admin: { header: 'X-Admin-Token', service: 'app', env: 'ADMIN_TOKEN' },
                    user: { header: 'Authorization', scheme: 'Bearer', service: 'api', env: 'API_TOKEN' },
                },
            },
        });
        if (r.ok) expect(r.recipe.roles!.admin).not.toHaveProperty('scheme');
    });

    it('leaves roles out when the recipe declares none', () => {
        const r = parseRecipe('version: 1\n');
        expect(r.ok && r.recipe).not.toHaveProperty('roles');
    });

    it.each([
        ['a bad env name', 'admin:\n  header: X-Admin-Token\n  service: app\n  env: "1BAD NAME"', 'env'],
        ['a bad header', 'admin:\n  header: "X Admin"\n  service: app\n  env: ADMIN_TOKEN', 'header'],
        ['a bad scheme', 'admin:\n  header: Authorization\n  scheme: "Bearer x"\n  service: app\n  env: ADMIN_TOKEN', 'scheme'],
        ['a bad role name', 'Admin:\n  header: X-Admin-Token\n  service: app\n  env: ADMIN_TOKEN', 'roles.Admin'],
        ['a missing service', 'admin:\n  header: X-Admin-Token\n  env: ADMIN_TOKEN', 'service'],
        ['an unknown field (a value in the recipe)', 'admin:\n  header: X-Admin-Token\n  service: app\n  env: ADMIN_TOKEN\n  value: hunter2', 'value'],
    ])('refuses %s', (_n, body, text) => {
        const r = parseRecipe(roles(body));
        expect(r.ok).toBe(false);
        expect(JSON.stringify(r)).toContain(text);
    });

    it('refuses more than 8 roles', () => {
        const body = Array.from({ length: 9 }, (_, i) => `r${i}:\n  header: X-A\n  service: app\n  env: E${i}`).join('\n');
        const r = parseRecipe(roles(body));
        expect(r.ok).toBe(false);
        expect(JSON.stringify(r)).toContain('at most 8');
    });
});
