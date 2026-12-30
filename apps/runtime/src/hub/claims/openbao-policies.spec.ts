import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

import { type HclBlock, type HclValue, parseHcl, policyPaths } from '../../testing/hcl';
import { CLAIM_ENVIRONMENT_POLICY, CLAIM_ORG_POLICY, CLAIM_TOKEN_ENTITY_PREFIX, CLAIM_TOKEN_MAX_REFS } from './claim-secret-tokens';

// What each identity of the shipped OpenBao (docker/openbao) may do, read from the files OpenBao loads. The live proof
// is the integration spec (libs/runtime/api/__tests__/claim-secret-tokens.integration.spec.ts) and the Go smoke tests;
// this one fails on the file itself, before anything runs.
const ROOT = join(__dirname, '..', '..', '..', '..', '..');
const POLICIES = join(ROOT, 'docker', 'openbao', 'policies');
const policy = (name: string) => policyPaths(readFileSync(join(POLICIES, `${name}.hcl`), 'utf8'));
const initialize = parseHcl(readFileSync(join(ROOT, 'docker', 'openbao', 'config', 'initialize.hcl'), 'utf8'));
const requests: HclBlock[] = initialize.blocks.flatMap((b) => (b.type === 'initialize' ? b.body.blocks.filter((r) => r.type === 'request') : []));
const requestTo = (path: string) => requests.find((r) => r.body.attributes.path === path);
const data = (r: HclBlock | undefined) => (r?.body.attributes.data ?? {}) as Record<string, HclValue>;
const sorted = (v: HclValue | undefined) => (Array.isArray(v) ? [...v].map(String).sort() : v);

describe('OpenBao as shipped: a stolen hub credential reads org secrets through claim tokens and can grant nothing else', () => {
    const hub = policy('kodus-runtime-hub');

    it('cannot write, change or delete an ACL policy', () => {
        for (const p of hub) expect(p.path.startsWith('sys/policies') || p.path.startsWith('sys/policy')).toBe(false);
        // The one sys/ path is the list of auth mounts (to learn the token mount's accessor): read only, never sudo.
        for (const p of hub.filter((x) => x.path.startsWith('sys/'))) {
            expect(p.path).toBe('sys/auth');
            expect(p.capabilities).toEqual(['read']);
        }
        for (const p of hub) expect(p.capabilities).not.toEqual(expect.arrayContaining(['sudo']));
        for (const p of hub) expect(p.capabilities).not.toEqual(expect.arrayContaining(['delete']));
        for (const p of hub) expect(p.path).not.toMatch(/^\*|\/\*$/);
    });

    it('writes only through the claim token role, the revoke and lookup by accessor, and the claim entities', () => {
        const writes = hub.filter((p) => p.capabilities.some((c) => c === 'create' || c === 'update' || c === 'patch')).map((p) => p.path).sort();
        expect(writes).toEqual(['auth/token/create/runtime-claim', 'auth/token/lookup-accessor', 'auth/token/revoke-accessor', 'identity/entity', 'identity/entity-alias']);
    });

    it('may name and tag only claim entities, never give one a policy, and alias them only on the token mount', () => {
        const entity = hub.find((p) => p.path === 'identity/entity')!;
        // allowed_parameters: every parameter not listed is refused (id, policies, disabled...).
        expect(Object.keys(entity.allowedParameters ?? {}).sort()).toEqual(['metadata', 'name']);
        expect(entity.allowedParameters!.name).toEqual([`${CLAIM_TOKEN_ENTITY_PREFIX}*`]);
        const alias = hub.find((p) => p.path === 'identity/entity-alias')!;
        expect(Object.keys(alias.allowedParameters ?? {}).sort()).toEqual(['canonical_id', 'mount_accessor', 'name']);
        expect(alias.allowedParameters!.name).toEqual([`${CLAIM_TOKEN_ENTITY_PREFIX}*`]);
        expect(alias.allowedParameters!.mount_accessor).toEqual(['auth_token_*']);
        // Reading an entity back (its id and aliases) only for claim entities.
        const reads = hub.filter((p) => p.path.startsWith('identity/') && p.capabilities.includes('read')).map((p) => p.path);
        expect(reads).toEqual([`identity/entity/name/${CLAIM_TOKEN_ENTITY_PREFIX}*`]);
    });

    it('mints through a token role that allows only the two static claim policies and claim entity aliases', () => {
        const role = data(requestTo('auth/token/roles/runtime-claim'));
        expect(sorted(role.allowed_policies)).toEqual([CLAIM_ENVIRONMENT_POLICY, CLAIM_ORG_POLICY].sort());
        expect(role.allowed_policies_glob).toBeUndefined();
        expect(role.allowed_entity_aliases).toEqual([`${CLAIM_TOKEN_ENTITY_PREFIX}*`]);
        expect(role).toMatchObject({ orphan: true, renewable: false, token_no_default_policy: true, token_type: 'service', token_explicit_max_ttl: '6h' });
    });

    it("a claim token's policies read one org's secrets, or one environment's pinned credentials, and nothing else", () => {
        const meta = (k: string) => `{{identity.entity.metadata.${k}}}`;
        expect(policy(CLAIM_ORG_POLICY)).toEqual([{ path: `runtime-kv/data/orgs/${meta('org')}/secrets/+`, capabilities: ['read'] }]);
        const env = policy(CLAIM_ENVIRONMENT_POLICY);
        // OpenBao's entity metadata holds at most 64 pairs: org, env and the refs.
        expect(CLAIM_TOKEN_MAX_REFS).toBeLessThanOrEqual(62);
        expect(env).toEqual(
            Array.from({ length: CLAIM_TOKEN_MAX_REFS }, (_, i) => ({ path: `runtime-kv/data/runtime/${meta('org')}/${meta('env')}/${meta(`ref_${i}`)}`, capabilities: ['read'] })),
        );
    });

    it('the self-initialization loads each of those policies from its file', () => {
        for (const name of ['kodus-runtime-api', 'kodus-runtime-hub', CLAIM_ORG_POLICY, CLAIM_ENVIRONMENT_POLICY]) {
            const write = data(requestTo(`sys/policies/acl/${name}`));
            expect(write.policy).toEqual({ eval_source: 'file', eval_type: 'string', path: `/openbao/policies/${name}.hcl` });
        }
    });
});

describe('OpenBao as shipped: one break-glass AppRole, ops-admin, an administrator of the secrets while held (keep it offline, rotate it after use)', () => {
    const OPS_ADMIN = 'kodus-runtime-ops-admin';
    // Deep Scan signs cloud connections' assertions with its own transit mount and AppRole.
    const DEEP_SCAN = 'kodus-deep-scan';
    const ROTATED_ROLES = ['kodus-runtime-api', 'kodus-runtime-hub', DEEP_SCAN, OPS_ADMIN];
    const APPLIED_POLICIES = ['kodus-runtime-api', 'kodus-runtime-hub', DEEP_SCAN, CLAIM_ORG_POLICY, CLAIM_ENVIRONMENT_POLICY];

    it('the self-initialization creates the ops-admin AppRole from files the installer writes in the server directory, and loads its policy', () => {
        expect(data(requestTo(`sys/policies/acl/${OPS_ADMIN}`)).policy).toEqual({ eval_source: 'file', eval_type: 'string', path: `/openbao/policies/${OPS_ADMIN}.hcl` });
        const role = data(requestTo(`auth/approle/role/${OPS_ADMIN}`));
        expect(role).toMatchObject({ token_policies: [OPS_ADMIN], token_no_default_policy: true, token_ttl: '15m', token_max_ttl: '15m', secret_id_ttl: '0' });
        // Bound to the operator's addresses (BAO_OPS_ADMIN_CIDRS), its secret id and its tokens.
        for (const k of ['secret_id_bound_cidrs', 'token_bound_cidrs']) expect(role[k]).toMatchObject({ eval_source: 'env', env_var: 'BAO_OPS_ADMIN_CIDRS' });
        expect(data(requestTo(`auth/approle/role/${OPS_ADMIN}/role-id`)).role_id).toMatchObject({ eval_source: 'file', path: '/openbao/secrets/ops-admin-role-id' });
        expect(data(requestTo(`auth/approle/role/${OPS_ADMIN}/custom-secret-id`)).secret_id).toMatchObject({ eval_source: 'file', path: '/openbao/secrets/ops-admin-secret-id' });
        // The hub's login is still the last request: a hub login that works means the whole init ran (testopenbao.WaitReady).
        expect(requests[requests.length - 1].body.attributes.path).toBe('auth/approle/role/kodus-runtime-hub/custom-secret-id');
    });

    it('is the only administrative AppRole a new store gets', () => {
        const roles = requests.map((r) => String(r.body.attributes.path)).filter((p) => /^auth\/approle\/role\/[^/]+$/.test(p)).sort();
        expect(roles).toEqual([`auth/approle/role/${DEEP_SCAN}`, 'auth/approle/role/kodus-runtime-api', 'auth/approle/role/kodus-runtime-hub', `auth/approle/role/${OPS_ADMIN}`]);
        expect(readdirSync(POLICIES).filter((f) => f.endsWith('.hcl')).sort()).toEqual([...APPLIED_POLICIES, OPS_ADMIN].map((n) => `${n}.hcl`).sort());
    });

    it('touches only the runtime AppRoles, the runtime policies, the claim token role and tokens by accessor; no secret path, no identity, sudo only to enable AppRole auth', () => {
        const ops = policy(OPS_ADMIN);
        for (const p of ops) {
            // Of the secrets mount, only its settings (runtime-kv/config: the versions kept per secret); never data or metadata.
            if (p.path !== 'runtime-kv/config') expect(p.path).not.toMatch(/^(runtime-kv|identity|sys\/(seal|unseal|audit|raw|rotate|generate-root|init|storage|leases))/);
            if (p.capabilities.includes('sudo')) expect(p.path).toBe('sys/auth/approle');
            const allowed =
                (['sys/mounts/runtime-kv', 'sys/mounts/deep-scan-transit'].includes(p.path) && p.capabilities.sort().join() === 'create,update') ||
                (p.path === 'runtime-kv/config' && p.capabilities.sort().join() === 'read,update') ||
                (p.path === 'sys/auth/approle' && p.capabilities.sort().join() === 'create,sudo,update') ||
                APPLIED_POLICIES.some((n) => p.path === `sys/policies/acl/${n}`) ||
                p.path === 'sys/policies/acl' ||
                p.path === 'sys/policies/acl/runtime-*' ||
                p.path === 'auth/token/roles/runtime-claim' ||
                p.path === 'auth/token/revoke-accessor' ||
                p.path === 'auth/token/revoke-self' ||
                ['kodus-runtime-api', 'kodus-runtime-hub', DEEP_SCAN].some((r) => p.path === `auth/approle/role/${r}` || p.path === `auth/approle/role/${r}/role-id`) ||
                ROTATED_ROLES.some((r) => [`auth/approle/role/${r}/custom-secret-id`, `auth/approle/role/${r}/secret-id`, `auth/approle/role/${r}/secret-id-accessor/*`].includes(p.path)) ||
                (['auth/approle/role/kodus-runtime-injector', 'sys/policies/acl/kodus-runtime-injector'].includes(p.path) && p.capabilities.join() === 'delete');
            expect({ path: p.path, allowed }).toEqual({ path: p.path, allowed: true });
        }
        // It cannot widen what it holds: neither its own policy nor its own role's settings or role id.
        expect(ops.filter((p) => p.path === `sys/policies/acl/${OPS_ADMIN}` || p.path === `auth/approle/role/${OPS_ADMIN}` || p.path === `auth/approle/role/${OPS_ADMIN}/role-id`)).toEqual([]);
        // The legacy per-org policies are only listed and removed, never written.
        expect(ops.find((p) => p.path === 'sys/policies/acl/runtime-*')!.capabilities.sort()).toEqual(['delete', 'read']);
        expect(ops.find((p) => p.path === 'sys/policies/acl')!.capabilities).toEqual(['list']);
    });
});

describe('OpenBao as shipped: the audit log names the accessor a session is ended with', () => {
    it('writes token accessors as they are and nothing else in the clear', () => {
        const server = parseHcl(readFileSync(join(ROOT, 'docker', 'openbao', 'config', 'openbao.hcl'), 'utf8'));
        const audit = server.blocks.filter((b) => b.type === 'audit');
        expect(audit).toHaveLength(1);
        // Revoking by accessor is ops-admin's way to end a session (auth/token/revoke-accessor): an HMAC'd accessor
        // cannot be given to it, and ops-admin has no sys/audit-hash.
        expect(audit[0].body.attributes.options).toEqual({ file_path: 'stdout', hmac_accessor: 'false' });
        expect(policy('kodus-runtime-ops-admin').some((p) => p.path === 'auth/token/revoke-accessor')).toBe(true);
    });
});

describe('OpenBao as shipped: one version per secret, so a replaced value is not kept behind the new one', () => {
    it('the self-initialization sets it on the mount, late in the list, and a first start never fails on it', () => {
        const r = requestTo('runtime-kv/config');
        expect(r?.body.attributes.operation).toBe('update');
        expect(data(r)).toEqual({ max_versions: 1 });
        // A KV v2 mount refuses requests until its upgrade ends, a moment after it is mounted: as late as the list allows
        // (the hub's login stays last, what a readiness check waits for), and allowed to fail.
        expect(r?.body.attributes.allow_failure).toBe(true);
        expect(requests.at(-2)).toBe(r);
        expect(requests.findIndex((x) => x.body.attributes.path === 'sys/mounts/runtime-kv')).toBe(0);
    });

    it('the roles script sets the same as ops-admin, and goes on when a store from before refuses it', () => {
        const script = readFileSync(join(ROOT, 'scripts', 'runtime', 'openbao-apply-roles.sh'), 'utf8');
        expect(script).toContain(`bao_call POST runtime-kv/config '{"max_versions":1}'`);
        expect(script).toMatch(/"\$kv_versions" == 403 \]\]; then echo "note:/);
        expect(policy('kodus-runtime-ops-admin').find((p) => p.path === 'runtime-kv/config')?.capabilities.sort()).toEqual(['read', 'update']);
        // No AppRole reads an earlier version through the mount's settings: the API's and the hub's policies do not name it.
        for (const name of ['kodus-runtime-api', 'kodus-runtime-hub']) expect(policy(name).some((p) => p.path === 'runtime-kv/config')).toBe(false);
    });
});

describe("OpenBao as shipped: the API destroys environment credentials, and still reads none", () => {
    const api = policy('kodus-runtime-api');

    it('may delete a superseded or removed environment credential, and list (names only) to purge an org', () => {
        expect(api.find((p) => p.path === 'runtime-kv/metadata/runtime/+/+/+')?.capabilities).toEqual(['delete']);
        expect(api.filter((p) => p.capabilities.includes('list')).map((p) => p.path).sort()).toEqual(['runtime-kv/metadata/runtime/+/', 'runtime-kv/metadata/runtime/+/+/']);
        for (const p of api.filter((x) => x.capabilities.includes('list'))) expect(p.capabilities).toEqual(['list']);
    });

    it('never reads a value or metadata back, and has no sudo', () => {
        for (const p of api) {
            expect(p.capabilities).not.toContain('read');
            expect(p.capabilities).not.toContain('sudo');
            expect(p.path.startsWith('runtime-kv/')).toBe(true);
        }
    });
});
