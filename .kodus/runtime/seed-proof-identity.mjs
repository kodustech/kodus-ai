// The Kody Runtime environment's test account (.kodus/runtime/compose.yml,
// service proof-identity): an organization owner a Proof signs in as, so a
// probe reaches the routes and screens behind a login.
//
// It goes through the product's own sign-up, as scripts/preview/seed-preview-org.ts
// does for PR previews, so it never drifts from what a real account is. The
// email and the password are test-only values written in the overlay: this
// environment lets anyone sign up anyway (cloud mode, open sign-up), so the
// account gives nothing a sign-up would not, and it lives only in the cell's
// throwaway database. The team is activated afterwards (proof-identity-team),
// the only step no route covers.
//
// Idempotent: a data reset restores the snapshot taken after the first boot,
// with the account in it, and this runs again: sign-up then answers that the
// user exists, and the sign-in proves it. It always exits 0, because a failed
// seed must not stop the environment from booting: a Proof without the
// account still tests the public routes, and its login probes say what failed.

const API = (process.env.PROOF_IDENTITY_API_URL ?? 'http://kodus-api:3001').replace(/\/+$/, '');
const EMAIL = process.env.KODY_PROOF_EMAIL ?? '';
const PASSWORD = process.env.KODY_PROOF_PASSWORD ?? '';
const NAME = process.env.KODY_PROOF_NAME ?? 'Kody Proof';

const log = (message) => console.log(`proof-identity: ${message}`);

async function call(method, path, { body, token } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${API}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let json;
    try {
        json = JSON.parse(text);
    } catch {
        json = undefined;
    }
    return { status: res.status, ok: res.ok, json, text };
}

// The API wraps answers in { data } (TransformInterceptor); read both shapes.
const dataOf = (json) => (json && typeof json === 'object' && 'data' in json ? json.data : json);

async function signIn() {
    const res = await call('POST', '/auth/login', { body: { email: EMAIL, password: PASSWORD } });
    return res.ok ? (dataOf(res.json)?.accessToken ?? null) : null;
}

// The web app sends a new organization to /setup until onboarding is marked
// done; a Proof has no Git provider to finish it with.
async function finishOnboarding(token) {
    const teams = await call('GET', '/team', { token });
    if (!teams.ok) throw new Error(`GET /team answered ${teams.status}`);
    const list = dataOf(teams.json);
    const teamId = Array.isArray(list) ? list[0]?.uuid : list?.uuid;
    if (!teamId) throw new Error('the account has no team');
    const current = await call('GET', `/parameters/find-by-key?key=platform_configs&teamId=${encodeURIComponent(teamId)}`, { token });
    const configValue = (current.ok && dataOf(current.json)?.configValue) || {};
    if (configValue.finishOnboard === true) return;
    const saved = await call('POST', '/parameters/create-or-update', {
        token,
        body: { key: 'platform_configs', configValue: { ...configValue, finishOnboard: true }, organizationAndTeamData: { teamId } },
    });
    if (!saved.ok) throw new Error(`POST /parameters/create-or-update answered ${saved.status}`);
}

async function main() {
    if (!EMAIL || !PASSWORD) {
        log('KODY_PROOF_EMAIL or KODY_PROOF_PASSWORD is not set: no test account');
        return;
    }
    const signUp = await call('POST', '/auth/signUp', { body: { name: NAME, email: EMAIL, password: PASSWORD } });
    const token = await signIn();
    if (!token) {
        log(`sign-up answered ${signUp.status} and the sign-in failed: no test account (${signUp.text.slice(0, 300)})`);
        return;
    }
    log(signUp.ok ? 'account created' : 'account already there');
    try {
        await finishOnboarding(token);
        log('onboarding marked done');
    } catch (error) {
        log(`could not mark onboarding done (${error?.message ?? error}): the web app opens on /setup`);
    }
}

main().catch((error) => log(`failed: ${error?.message ?? error}`));
