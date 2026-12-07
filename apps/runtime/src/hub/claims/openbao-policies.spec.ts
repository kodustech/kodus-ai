import { readFileSync } from 'fs';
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

describe('OpenBao as shipped: a break-glass admin AppRole, root-equivalent while held (keep it offline, rotate it after use)', () => {
    const RUNTIME_ROLES = ['kodus-runtime-admin', 'kodus-runtime-api', 'kodus-runtime-hub'];

    it('the self-initialization creates the admin AppRole from files the installer writes, and loads its policy', () => {
        expect(data(requestTo('sys/policies/acl/kodus-runtime-admin')).policy).toEqual({ eval_source: 'file', eval_type: 'string', path: '/openbao/policies/kodus-runtime-admin.hcl' });
        expect(data(requestTo('auth/approle/role/kodus-runtime-admin'))).toMatchObject({ token_policies: ['kodus-runtime-admin'], token_no_default_policy: true, secret_id_ttl: '0' });
        expect(data(requestTo('auth/approle/role/kodus-runtime-admin/role-id')).role_id).toMatchObject({ eval_source: 'file', path: '/openbao/secrets/admin-role-id' });
        expect(data(requestTo('auth/approle/role/kodus-runtime-admin/custom-secret-id')).secret_id).toMatchObject({ eval_source: 'file', path: '/openbao/secrets/admin-secret-id' });
        // The hub's login is still the last request: a hub login that works means the whole init ran (testopenbao.WaitReady).
        expect(requests[requests.length - 1].body.attributes.path).toBe('auth/approle/role/kodus-runtime-hub/custom-secret-id');
    });

    it('touches only the runtime AppRoles, the runtime policies, the claim token role and tokens by accessor; no direct secret path, no sudo (rewriting a runtime policy is how it could reach one)', () => {
        const admin = policy('kodus-runtime-admin');
        for (const p of admin) {
            expect(p.capabilities).not.toEqual(expect.arrayContaining(['sudo']));
            expect(p.path).not.toMatch(/^(runtime-kv|identity|sys\/(mounts|auth|seal|unseal|audit|raw|rotate|generate-root|init|storage|leases))/);
            const allowed =
                RUNTIME_ROLES.some((r) => p.path === `auth/approle/role/${r}` || p.path === `auth/approle/role/${r}/*`) ||
                p.path === 'sys/policies/acl' ||
                p.path === 'sys/policies/acl/kodus-runtime-*' ||
                p.path === 'sys/policies/acl/runtime-*' ||
                p.path === 'auth/token/roles/runtime-claim' ||
                p.path === 'auth/token/revoke-accessor' ||
                p.path === 'auth/token/lookup-accessor' ||
                (['auth/approle/role/kodus-runtime-injector', 'sys/policies/acl/kodus-runtime-injector'].includes(p.path) && p.capabilities.join() === 'delete');
            expect({ path: p.path, allowed }).toEqual({ path: p.path, allowed: true });
        }
        // The legacy per-org policies are only removed, never written.
        expect(admin.find((p) => p.path === 'sys/policies/acl/runtime-*')!.capabilities.sort()).toEqual(['delete', 'read']);
        expect(admin.find((p) => p.path === 'sys/policies/acl')!.capabilities).toEqual(['list']);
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
