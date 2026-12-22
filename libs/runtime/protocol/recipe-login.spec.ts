import { parseRecipe } from './recipe';

// docs/runtime/environment-login.md: the `login:` block. The cell ignores it (the worker resolves it); the refusals live here.
const recipe = (body: string) => `version: 1\nlogin:\n${body.replace(/^/gm, '  ')}\n`;
const SELECTORS = 'email_selector: "input[name=email]"\npassword_selector: "input[type=password]"\nsubmit_selector: "button[type=submit]"\nsigned_in_selector: "[data-testid=user-menu]"';
const FULL = `path: /login\nemail:\n  service: app\n  env: E2E_EMAIL\npassword:\n  service: app\n  env: E2E_PASSWORD\n${SELECTORS}`;

describe('recipe login block', () => {
    it('resolves the login with its email and password read from a service variable', () => {
        const r = parseRecipe(recipe(FULL));
        expect(r).toMatchObject({
            ok: true,
            recipe: {
                login: {
                    path: '/login',
                    email: { service: 'app', env: 'E2E_EMAIL' },
                    password: { service: 'app', env: 'E2E_PASSWORD' },
                    emailSelector: 'input[name=email]',
                    passwordSelector: 'input[type=password]',
                    submitSelector: 'button[type=submit]',
                    signedInSelector: '[data-testid=user-menu]',
                },
            },
        });
    });

    it('takes a literal email (a test-only value) but never a literal password', () => {
        const literal = parseRecipe(recipe(`path: /login\nemail:\n  value: qa@example.test\npassword:\n  service: app\n  env: E2E_PASSWORD\n${SELECTORS}`));
        expect(literal).toMatchObject({ ok: true, recipe: { login: { email: { value: 'qa@example.test' } } } });
        const bad = parseRecipe(recipe(`path: /login\nemail:\n  value: qa@example.test\npassword:\n  value: hunter2hunter2\n${SELECTORS}`));
        expect(bad.ok).toBe(false);
        expect(JSON.stringify(bad)).not.toContain('hunter2hunter2');
    });

    it('leaves login out when the recipe declares none', () => {
        const r = parseRecipe('version: 1\n');
        expect(r.ok && r.recipe).not.toHaveProperty('login');
    });

    it.each([
        ['an off-app path', FULL.replace('path: /login', 'path: //evil.example/'), 'path'],
        ['a path that reads the code', FULL.replace('path: /login', 'path: /.env.local'), 'path'],
        ['a missing submit selector', FULL.replace(/submit_selector.*\n/, ''), 'submit_selector'],
        ['an internal selector', FULL.replace('input[name=email]', 'internal:text=x'), 'selector'],
        ['a bad env name', FULL.replace('E2E_PASSWORD', '"1 BAD"'), 'env'],
        ['an email with both a value and a variable', FULL.replace('email:\n  service: app\n  env: E2E_EMAIL', 'email:\n  value: qa@example.test\n  service: app\n  env: E2E_EMAIL'), 'email'],
        ['an unknown field', `${FULL}\ntoken: abc`, 'token'],
    ])('refuses %s', (_n, body, text) => {
        const r = parseRecipe(recipe(body));
        expect(r.ok).toBe(false);
        expect(JSON.stringify(r)).toContain(text);
    });
});
