import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';

import * as yaml from 'js-yaml';

// The dev stack's OpenBao material (scripts/runtime/dev-openbao.sh, docker-compose.dev.yml): the hub's AppRole mints a
// read token for any organization, so it lives where only runtime-hub mounts; the directory every service mounts
// (/certs) holds the API's own AppRole, which writes and never reads a value back.

const ROOT = join(__dirname, '../../../..');
const hasOpenssl = (() => {
    try {
        execFileSync('openssl', ['version'], { stdio: 'ignore' });
        return true;
    } catch {
        return false;
    }
})();

(hasOpenssl ? describe : describe.skip)('dev OpenBao material', () => {
    let dir: string;
    let certs: string;
    let server: string;
    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), 'dev-openbao-'));
        certs = join(dir, '.runtime-certs');
        server = join(dir, '.runtime-openbao');
        const run = () => execFileSync('bash', [join(ROOT, 'scripts/runtime/dev-openbao.sh'), certs], { cwd: dir, env: { PATH: process.env.PATH ?? '', HOME: dir }, stdio: 'ignore' });
        run();
        // An earlier layout left the hub's files where every service mounts: a rerun removes them.
        for (const f of ['hub-role-id', 'hub-secret-id', 'hub-client.pem', 'hub-client.key']) execFileSync('cp', [join(server, f), join(certs, 'openbao', f)]);
        run();
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it("keeps the hub's AppRole and client key out of the directory every service mounts", () => {
        const shared = readdirSync(join(certs, 'openbao')).sort();
        expect(shared).toEqual(['api-client.key', 'api-client.pem', 'api-role-id', 'api-secret-id', 'api.env', 'ca.pem', 'hub.env']);
        expect(readdirSync(join(server, 'hub')).sort()).toEqual(['hub-client.key', 'hub-client.pem', 'hub-role-id', 'hub-secret-id']);
        expect(existsSync(join(certs, 'openbao', 'ops-admin-secret-id'))).toBe(false);
    });

    it('names in hub.env only files of the directory runtime-hub alone mounts, and in api.env only files of the shared one', () => {
        const paths = (file: string) =>
            readFileSync(join(certs, 'openbao', file), 'utf8')
                .split('\n')
                .filter((l) => /_FILE=/.test(l))
                .map((l) => l.split('=')[1]);
        const hub = paths('hub.env');
        expect(hub.filter((p) => !p.endsWith('/ca.pem')).every((p) => p.startsWith('/openbao-hub/hub-'))).toBe(true);
        expect(hub.filter((p) => p.endsWith('/ca.pem'))).toEqual(['/certs/openbao/ca.pem']);
        expect(paths('api.env').every((p) => p.startsWith('/certs/openbao/') && !p.includes('hub-'))).toBe(true);
    });

    (process.getuid?.() === 0 ? it.skip : it)('stops with the reason when the server directory is one this user cannot write', () => {
        const locked = join(dir, 'locked');
        mkdirSync(locked, { mode: 0o555 });
        const result = spawnSync('bash', [join(ROOT, 'scripts/runtime/dev-openbao.sh'), join(dir, 'other-certs')], {
            cwd: dir,
            env: { PATH: process.env.PATH ?? '', HOME: dir, RUNTIME_OPENBAO_DIR: locked },
            encoding: 'utf8',
        });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('is not writable by');
        expect(readdirSync(locked)).toEqual([]);
    });

    it('the dev compose mounts that directory into runtime-hub and into no other service', () => {
        const compose = yaml.load(readFileSync(join(ROOT, 'docker-compose.dev.yml'), 'utf8')) as { services: Record<string, { volumes?: unknown[] }> };
        const mounting = Object.entries(compose.services)
            .filter(([, s]) => (s.volumes ?? []).some((v) => typeof v === 'string' && /\.runtime-openbao\}?\/hub:/.test(v)))
            .map(([name]) => name);
        expect(mounting).toEqual(['runtime-hub']);
        expect(compose.services['runtime-hub'].volumes).toContain('${RUNTIME_OPENBAO_DIR:-./.runtime-openbao}/hub:/openbao-hub:ro');
        // The whole server directory (unseal key, every AppRole) stays with the two OpenBao services.
        const whole = Object.entries(compose.services)
            .filter(([, s]) => (s.volumes ?? []).some((v) => typeof v === 'string' && /\.runtime-openbao\}?:/.test(v)))
            .map(([name]) => name)
            .sort();
        expect(whole).toEqual(['runtime-openbao', 'runtime-openbao-db']);
    });
});

// The same material seen from the compose files: both directories sit in the checkout by default, and the dev services mount the
// checkout as their code. A service reads a file of them only through a mount that names the directory; inside a mount of a
// directory above them (the code mount) an empty tmpfs covers both.

type ComposeService = { volumes?: unknown[]; tmpfs?: unknown };
type Compose = { services: Record<string, ComposeService> };
const MATERIAL = ['.runtime-openbao', '.runtime-certs'];

/** `${NAME:-default}` and `${NAME-default}` read as their default: the layout of a stack nobody configured. */
const withDefaults = (value: string) => value.replace(/\$\{[A-Z0-9_]+:?-([^}]*)\}/g, '$1');

/** A bind mount's host directory (relative to the compose file, normalized) and container path; null for a named or anonymous volume. */
function bindOf(volume: unknown): { source: string; target: string } | null {
    let source: unknown;
    let target: unknown;
    if (typeof volume === 'string') [source, target] = withDefaults(volume).split(':');
    else if (volume && typeof volume === 'object') ({ source, target } = volume as { source?: unknown; target?: unknown });
    if (typeof source !== 'string' || typeof target !== 'string' || !/^\.{1,2}(\/|$)/.test(source)) return null;
    return { source: posix.normalize(source).replace(/\/$/, ''), target: target.replace(/\/$/, '') };
}

const covers = (service: ComposeService) => ([] as unknown[]).concat(service.tmpfs ?? []).map((t) => String(t).split(':')[0].replace(/\/$/, ''));
/** True when `dir` is `ancestor` or below it; both relative to the compose file. */
const within = (dir: string, ancestor: string) => ancestor === '.' || /^\.\.(\/\.\.)*$/.test(ancestor) || dir === ancestor || dir.startsWith(`${ancestor}/`);

/** Where a service sees `dir`: `named` mounts of the directory or of a part of it, and `throughParent` container paths no tmpfs covers. */
function reach(service: ComposeService, dir: string) {
    const named: string[] = [];
    const throughParent: string[] = [];
    for (const volume of service.volumes ?? []) {
        const bind = bindOf(volume);
        if (!bind) continue;
        if (within(bind.source, dir)) named.push(`${bind.source}:${bind.target}`);
        else if (within(dir, bind.source)) {
            const seenAt = `${bind.target}/${posix.relative(bind.source, dir)}`;
            if (!covers(service).some((c) => seenAt === c || (seenAt.startsWith(`${c}/`) && c.startsWith(`${bind.target}/`)))) throughParent.push(seenAt);
        }
    }
    return { named, throughParent };
}

/** A service with the template it merges (`<<`) applied the way compose reads it: the service's own keys win, whole. */
function merged(service: ComposeService & { '<<'?: ComposeService | ComposeService[] }): ComposeService {
    const { '<<': templates, ...own } = service;
    return Object.assign({}, ...([] as ComposeService[]).concat(templates ?? []).reverse(), own);
}
function loadCompose(file: string): Compose {
    const { services } = yaml.load(readFileSync(join(ROOT, file), 'utf8')) as Compose;
    return { services: Object.fromEntries(Object.entries(services).map(([name, s]) => [name, merged(s)])) };
}
const servicesWith = (compose: Compose, pick: (service: ComposeService) => boolean) =>
    Object.entries(compose.services)
        .filter(([, s]) => pick(s))
        .map(([name]) => name)
        .sort();

describe('dev Runtime material in the compose files', () => {
    const files = ['docker-compose.dev.yml', 'docker-compose.runtime.yml'];

    it.each(files)('%s: no service reads .runtime-openbao or .runtime-certs through the mount of a directory above them', (file) => {
        const compose = loadCompose(file);
        const seen = Object.entries(compose.services).flatMap(([name, s]) => MATERIAL.flatMap((dir) => reach(s, dir).throughParent.map((path) => `${name}: ${path}`)));
        expect(seen).toEqual([]);
        // The services this is about: the ones that mount the checkout as their code.
        const mountingTheCheckout = servicesWith(compose, (s) => (s.volumes ?? []).some((v) => bindOf(v)?.source === '.'));
        expect(mountingTheCheckout).toEqual(expect.arrayContaining(file === 'docker-compose.dev.yml' ? ['kodus-api', 'runtime-hub', 'runtime-worker', 'webhooks', 'worker'] : ['runtime-hub', 'runtime-worker']));
    });

    it('the dev compose names each directory only in the services that read a file of it', () => {
        const compose = loadCompose('docker-compose.dev.yml');
        const naming = (dir: string, part?: string) => servicesWith(compose, (s) => reach(s, dir).named.some((m) => m.split(':')[0] === (part ?? dir)));
        // The server's directory (unseal key, every AppRole): OpenBao and its database init.
        expect(naming('.runtime-openbao')).toEqual(['runtime-openbao', 'runtime-openbao-db']);
        // The hub's AppRole and OpenBao client certificate.
        expect(naming('.runtime-openbao', '.runtime-openbao/hub')).toEqual(['runtime-hub']);
        expect(servicesWith(compose, (s) => reach(s, '.runtime-openbao').named.length > 0)).toEqual(['runtime-hub', 'runtime-openbao', 'runtime-openbao-db']);
        // /certs: the API (openbao/api.env and the files it names), the hub, the worker and the fleet (container.env, fleet.env, pools/)
        // and the preview edge (preview.env). The evidence bucket init and the product's workers read no certificate.
        expect(naming('.runtime-certs')).toEqual(['kodus-api', 'runtime-fleet', 'runtime-hub', 'runtime-preview-edge', 'runtime-worker']);
        // The deep scan worker reads its own AppRole, from a part of it that holds nothing else.
        const deepScan = naming('.runtime-certs', '.runtime-certs/openbao-deep-scan');
        expect(deepScan).toEqual(['worker-security-scan']);
        expect(reach(compose.services['worker-security-scan'], '.runtime-certs').named).toEqual(['.runtime-certs/openbao-deep-scan:/certs/openbao-deep-scan']);
        expect(servicesWith(compose, (s) => reach(s, '.runtime-certs').named.length > 0)).toEqual([...naming('.runtime-certs'), ...deepScan].sort());
    });

    it('the isolated test stack names neither directory', () => {
        const compose = loadCompose('docker-compose.runtime.yml');
        expect(servicesWith(compose, (s) => MATERIAL.some((dir) => reach(s, dir).named.length > 0))).toEqual([]);
    });

    it('the overrides scripts/runtime/dev-up.sh renders add no mount of the checkout or of either directory', () => {
        const dir = join(ROOT, 'scripts/runtime/dev-agent37');
        const sources = readdirSync(dir)
            .filter((f) => /^compose\..*\.tmpl$/.test(f))
            .flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n'))
            .map((line) => /^\s+- ['"]?([^\s'":]+):\//.exec(line)?.[1])
            .filter((source): source is string => source !== undefined);
        expect(sources).toEqual(['@@FLEET_DIR@@/provider.env']);
    });

    describe('what counts as reaching a directory', () => {
        const checkout = '.:/usr/src/app:delegated';
        const cover = ['/usr/src/app/.runtime-openbao:ro', '/usr/src/app/.runtime-certs:ro'];
        it.each<[string, ComposeService, unknown[]]>([
            ['the checkout with no cover', { volumes: [checkout] }, ['/usr/src/app/.runtime-openbao']],
            ['the checkout in the long form', { volumes: [{ type: 'bind', source: './', target: '/code' }] }, ['/code/.runtime-openbao']],
            ['a directory above the checkout', { volumes: ['..:/work'] }, [expect.stringMatching(/^\/work\/[^/]+\/\.runtime-openbao$/)]],
            ['a cover of the other directory only', { volumes: [checkout], tmpfs: [cover[1]] }, ['/usr/src/app/.runtime-openbao']],
            ['a cover at another mount path', { volumes: ['.:/app'], tmpfs: cover }, ['/app/.runtime-openbao']],
            ['the checkout with both covered', { volumes: [checkout], tmpfs: cover }, []],
            ['one cover given as a string', { volumes: [checkout], tmpfs: cover[0] }, []],
            ['a directory beside them', { volumes: ['./apps/web:/usr/src/app:delegated', './libs:/usr/libs', 'node_modules_cache:/usr/src/app/node_modules'] }, []],
            ['a mount that names the directory', { volumes: ['${RUNTIME_OPENBAO_DIR:-./.runtime-openbao}/hub:/openbao-hub:ro'] }, []],
        ])('%s', (_name, service, expected) => {
            expect(reach(service, '.runtime-openbao').throughParent).toEqual(expected);
        });

        it('a mount that names the directory, or a part of it, is reported as named', () => {
            expect(reach({ volumes: ['${RUNTIME_OPENBAO_DIR:-./.runtime-openbao}/hub:/openbao-hub:ro'] }, '.runtime-openbao').named).toEqual(['.runtime-openbao/hub:/openbao-hub']);
            expect(reach({ volumes: ['${RUNTIME_CERTS_DIR:-./.runtime-certs}:/certs:ro'] }, '.runtime-certs').named).toEqual(['.runtime-certs:/certs']);
            expect(reach({ volumes: ['${RUNTIME_CERTS_DIR:-./.runtime-certs}:/certs:ro'] }, '.runtime-openbao').named).toEqual([]);
        });
    });
});
