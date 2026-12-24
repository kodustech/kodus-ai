import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';

import * as yaml from 'js-yaml';

import { type HostClass, poolSpecHash, presetOfPoolClass } from '@libs/runtime/fleet/pool';

import { recommendedHosts } from './egress-hosts';
import { resolvePoolDocuments } from './pool-apply';
import { networkOf } from './providers/agent37/agent37-provider';

// `runtime-fleet apply` (docs/runtime/host-providers.md §5.2): pool files from the infra repository become the
// stored pools, with their class resolved. A file is applied whole or not at all.

const agent37Class = { kind: 'HostClass', name: 'agent37-large-cell', provider: 'agent37', agent37: { size: '4x16', base: 'kodus-cell-r42-gvisor' } };
const perRunPool = (over: Record<string, unknown> = {}) => ({
    kind: 'HostPool',
    name: 'agent37-eu-perrun',
    scope: 'kodus',
    provider: 'agent37',
    lifecycle: 'perRun',
    hostClass: 'agent37-large-cell',
    labels: { residency: 'eu', backend: 'docker-gvisor', tenancy: 'run' },
    admission: { allowOrgs: ['org-kodus'] },
    price: { usdPerHostHour: 0.072, source: 'list' },
    ...over,
});
const docs = (...d: unknown[]) => d.map((doc, i) => ({ source: `pools.yaml#${i + 1}`, doc }));

describe('resolving pool files', () => {
    it('a agent37 pool and its class from separate documents become one stored pool, class inline, with its spec hash', () => {
        const r = resolvePoolDocuments(docs(agent37Class, perRunPool()), { allowFake: false });
        if (r.ok === false) throw new Error(r.errors.join('\n'));
        expect(r.pools).toHaveLength(1);
        const [p] = r.pools;
        expect(p.poolId).toBe('agent37-eu-perrun');
        expect(p.pool.hostClass).toMatchObject({ provider: 'agent37', agent37: { size: '4x16', base: 'kodus-cell-r42-gvisor' } });
        expect(p.specHash).toBe(poolSpecHash(p.pool));
    });

    // docs/runtime/shared-image-store.md section 3: the pool names its store, and swapping the provider is a config change only.
    it("a pool names its image store in its own file, stored with the pool, and the store never makes a host stale", () => {
        const withStore = resolvePoolDocuments(docs(agent37Class, perRunPool({ imageStore: { provider: 'oci-registry', endpoint: 'https://store.example' } })), { allowFake: false });
        const without = resolvePoolDocuments(docs(agent37Class, perRunPool()), { allowFake: false });
        if (withStore.ok === false || without.ok === false) throw new Error('the files did not resolve');
        expect(withStore.pools[0].pool.imageStore).toMatchObject({ provider: 'oci-registry', endpoint: 'https://store.example', prefix: 'kodus-ci' });
        expect(withStore.pools[0].specHash).toBe(without.pools[0].specHash);
    });

    it('refuses a pool whose image store is plain HTTP on a real host, so a customer image never crosses the wire in clear', () => {
        const r = resolvePoolDocuments(docs(agent37Class, perRunPool({ imageStore: { provider: 'oci-registry', endpoint: 'http://store.example' } })), { allowFake: false });
        expect(r.ok).toBe(false);
    });

    it('refuses the whole file and names every problem: a class nobody defines, a field the schema does not know, a provider with no adapter, two pools with one id', () => {
        const r = resolvePoolDocuments(
            docs(
                agent37Class,
                perRunPool({ hostClass: 'agent37-xlarge' }),
                { ...perRunPool({ name: 'agent37-us' }), apiKey: 'sk_should-never-be-here' },
                { kind: 'HostPool', name: 'aws-use2', scope: 'kodus', provider: 'aws', lifecycle: 'pooled', capacity: { min: 0, max: 2 }, hostClass: { kind: 'HostClass', name: 'aws-a', provider: 'aws', aws: {} } },
                perRunPool({ weight: 5 }),
                perRunPool({ weight: 6 }),
                { kind: 'NodePool' },
            ),
            { allowFake: false },
        );
        expect(r.ok).toBe(false);
        const errors = r.ok === false ? r.errors : [];
        expect(errors).toEqual(
            expect.arrayContaining([
                expect.stringMatching(/pools\.yaml#2: .*agent37-xlarge/),
                expect.stringMatching(/pools\.yaml#3: .*apiKey/),
                expect.stringMatching(/pools\.yaml#4: .*no adapter/),
                expect.stringMatching(/pools\.yaml#6: .*agent37-eu-perrun.*more than once/),
                expect.stringMatching(/pools\.yaml#7: .*kind/),
            ]),
        );
        // A value from the file is never echoed: a key pasted by mistake stays out of the pipeline's log.
        expect(errors.join('\n')).not.toContain('sk_should-never-be-here');
    });

    it('a agent37 pool needs no org list: which orgs run is decided by their setup in the product (track and plan), not by the pool', () => {
        const noAdmission = resolvePoolDocuments(docs(agent37Class, perRunPool({ admission: undefined })), { allowFake: false });
        expect(noAdmission.ok).toBe(true);
    });

    it('a agent37 class names the cell base its hosts start from', () => {
        const noBase = resolvePoolDocuments(docs({ ...agent37Class, agent37: { size: '4x16' } }, perRunPool()), { allowFake: false });
        expect(noBase.ok === false && noBase.errors.join()).toMatch(/base/);
    });

    it("a agent37 class's base is a cell base, never an environment template: one org's baked data would boot every org's hosts", () => {
        const r = resolvePoolDocuments(docs({ ...agent37Class, agent37: { size: '4x16', base: 'kodus-env-0a1b2c3d4e-5f6a7b8c9d-0011223344556677' } }, perRunPool()), { allowFake: false });
        expect(r.ok === false && r.errors.join()).toMatch(/kodus-cell-/);
    });

    it('a fake pool is for dev only', () => {
        const fake = { kind: 'HostPool', name: 'fake-perrun', scope: 'kodus', provider: 'fake', lifecycle: 'perRun', hostClass: { kind: 'HostClass', name: 'fake', provider: 'fake' } };
        expect(resolvePoolDocuments(docs(fake), { allowFake: false }).ok).toBe(false);
        expect(resolvePoolDocuments(docs(fake), { allowFake: true }).ok).toBe(true);
    });

    it('a file with no pool in it is refused', () => {
        expect(resolvePoolDocuments(docs(agent37Class), { allowFake: false })).toEqual({ ok: false, errors: [expect.stringMatching(/no HostPool/)] });
    });
});

/** dev-up.sh `render_pools` on an already rendered template (its `render` is a copy here): the real script, not a copy of it. */
function renderPools(text: string): string {
    const dir = fs.mkdtempSync(`${os.tmpdir()}/pools-`);
    try {
        fs.writeFileSync(`${dir}/in.yaml`, text);
        const script = `${__dirname}/../../../../scripts/runtime/dev-up.sh`;
        execFileSync('bash', ['-c', 'die(){ echo "$*" >&2; exit 1; }; render(){ cp "$1" "$2"; }; eval "$(sed -n \'/^render_pools() {/,/^}/p\' "$0")"; render_pools "$1" "$2"', script, `${dir}/in.yaml`, `${dir}/out.yaml`]);
        return fs.readFileSync(`${dir}/out.yaml`, 'utf8');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

describe('the dev-agent37 pool templates', () => {
    // scripts/runtime/dev-agent37/*.yaml.tmpl: the pilot pool is the dev pool with another class base and name, so Runs
    // of the pilot org land on cells that were not built with -dev (docs/runtime/pilot-runbook.md "Pilot cells (no -dev)").
    const render = (name: string, vars: Record<string, string>) => {
        let text = fs.readFileSync(`${__dirname}/../../../../scripts/runtime/dev-agent37/${name}`, 'utf8');
        for (const [k, v] of Object.entries(vars)) text = text.split(`@@${k}@@`).join(v);
        expect(text).not.toMatch(/@@[A-Z_]+@@/);
        // The dev pool file as dev-up.sh writes it: its own render_pools appends the other shapes' classes.
        if (name === 'agent37-dev.yaml.tmpl') text = renderPools(text);
        const r = resolvePoolDocuments(yaml.loadAll(text).map((doc, i) => ({ source: `${name}#${i + 1}`, doc })), { allowFake: false });
        if (r.ok === false) throw new Error(r.errors.join('\n'));
        return r.pools;
    };
    const org = '00000000-0000-0000-0000-000000000000';
    const hub = 'hub.dev.example';
    const devVars = { CELL_BASE: 'kodus-cell-dev', ORGS: org, IMAGE_STORE: '', HUB_HOST: hub, IMAGE_STORE_ALLOW: '', HUB_IP_ALLOW: '' };
    const allowOf = (p: { pool: { hostClass?: unknown } }): string[] => {
        const cls = p.pool.hostClass as { provider: string; agent37?: { network?: { allow: string[] } } };
        return cls.agent37?.network?.allow ?? [];
    };

    it('the dev pool runs on a 4 vCPU / 32 GB agent37 class from its template base, for the admitted orgs only', () => {
        const [dev] = render('agent37-dev.yaml.tmpl', devVars);
        expect(dev.poolId).toBe('agent37-dev');
        expect(dev.pool.hostClass).toMatchObject({ provider: 'agent37', agent37: { size: '4x32', diskGb: 100, ttlSeconds: 7200, base: 'kodus-cell-dev' } });
        expect(dev.pool).toMatchObject({ provider: 'agent37', lifecycle: 'perRun', labels: { backend: 'docker-gvisor', isolation: 'sandboxed-container' }, admission: { allowOrgs: [org] } });
    });
    // An 8x32 host has a large environment's memory and more cores; an xlarge one was sold 64 GB and never lands on it.
    it('a pool of 8 vCPU / 32 GB hosts serves the large environments', () => {
        expect(presetOfPoolClass({ provider: 'agent37', agent37: { size: '8x32' } })).toBe('large');
    });
    // The environment's size IS the VM: the dev stack has one perRun pool per agent37 shape, each on its own class with the
    // same base, fence and limits, so placement finds the pool of every preset.
    it('the dev stack has one perRun pool per machine size shape, same base, fence and limits', () => {
        const pools = render('agent37-dev.yaml.tmpl', devVars);
        expect(pools.map((p) => [p.poolId, (p.pool.hostClass as Extract<HostClass, { provider: 'agent37' }>).agent37.size, presetOfPoolClass(p.pool.hostClass)])).toEqual([
            ['agent37-dev', '4x32', 'large'],
            ['agent37-dev-s', '4x8', 'small'],
            ['agent37-dev-m', '4x16', 'medium'],
            ['agent37-dev-xl', '8x64', 'xlarge'],
        ]);
        for (const p of pools) {
            expect(allowOf(p)).toEqual(allowOf(pools[0]));
            expect(p.pool).toMatchObject({ lifecycle: 'perRun', admission: { allowOrgs: [org] }, perRun: { registrationTimeoutSeconds: 180, maxRunMinutes: 120 }, hostClass: { agent37: { base: 'kodus-cell-dev', diskGb: 100 } } });
            expect(p.pool.perRun.warm).toBeUndefined();
        }
    });
    // The class's network.allow (agent37's fence outside the VM): it parses, names what a Run and a template build reach
    // (the hub, Docker Hub and its blob hosts, npm, the repository download, the mirror's upstreams, the egress resolver),
    // and leaves room under agent37's 100 for the recommended list and the environment's approvals the fleet adds.
    it('the dev pool fences its hosts with an allow list that reaches the hub, Docker Hub, npm and GitHub, with room for the claim hosts', () => {
        const [dev] = render('agent37-dev.yaml.tmpl', devVars);
        const allow = allowOf(dev);
        expect(allow[0]).toBe(hub);
        expect(allow).toEqual(
            expect.arrayContaining([
                '1.1.1.1',
                'registry-1.docker.io',
                'auth.docker.io',
                'production.cloudfront.docker.com',
                'registry.npmjs.org',
                'api.github.com',
                'codeload.github.com',
                'objects.githubusercontent.com',
                'pypi.org',
                'proxy.golang.org',
                'storage.googleapis.com',
                'deb.debian.org',
            ]),
        );
        expect(new Set(allow).size).toBe(allow.length);
        const withClaims = networkOf((dev.pool.hostClass as Extract<HostClass, { provider: 'agent37' }>).agent37, recommendedHosts());
        expect(withClaims).not.toBe('allow-all');
        expect((withClaims as { allow: string[] }).allow.length).toBeLessThanOrEqual(50);
    });
    it('the dev pool adds the image store host to its allow list when dev-up.sh renders one', () => {
        const [dev] = render('agent37-dev.yaml.tmpl', { ...devVars, IMAGE_STORE_ALLOW: '      - store.dev.example' });
        expect(allowOf(dev)).toEqual(expect.arrayContaining([hub, 'store.dev.example']));
    });
    it("the pilot pool has the dev pool's sizes, limits, admission and allow list, on its own class and the pilot cell base", () => {
        const [dev] = render('agent37-dev.yaml.tmpl', devVars);
        const [pilot] = render('agent37-pilot.yaml.tmpl', { PILOT_CELL_BASE: 'kodus-cell-r1-gvisor', ORGS: org, HUB_HOST: hub });
        expect(allowOf(pilot)).toEqual(allowOf(dev));
        expect(pilot.poolId).toBe('agent37-pilot');
        expect(pilot.pool.hostClass).toMatchObject({ provider: 'agent37', agent37: { size: '4x32', ttlSeconds: 7200, base: 'kodus-cell-r1-gvisor' } });
        const { hostClass: devClass, ...devRest } = dev.pool as unknown as Record<string, unknown>;
        const { hostClass: pilotClass, ...pilotRest } = pilot.pool as unknown as Record<string, unknown>;
        expect({ ...pilotRest, name: undefined }).toEqual({ ...devRest, name: undefined });
        expect({ ...(pilotClass as { agent37: object }).agent37, base: undefined }).toEqual({ ...(devClass as { agent37: object }).agent37, base: undefined });
    });
});
