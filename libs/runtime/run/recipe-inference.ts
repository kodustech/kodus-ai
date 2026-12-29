import * as yaml from 'js-yaml';

import { testValueFor } from '@libs/runtime/blockers/catalog';
import type { ExposeKind } from '@libs/runtime/contracts/enums';
import type { RecipeInferenceGap } from '@libs/runtime/contracts/runtime-commands';

import { parseRecipeSummary } from './recipe';
import { UNTRUSTED_YAML } from '@libs/runtime/protocol/yaml-limits';

// The first, deterministic step of the learning loop (docs "Ciclo de aprender":
// infer, try, prove, reproduce). With no recipe on the default branch, the
// product reads a few root files at that commit and writes a recipe from their
// structured fields only: compose services, ports, images and healthchecks, the
// Dockerfile's EXPOSE, ENV PORT and HEALTHCHECK, and package.json scripts and
// dependencies. No LLM, no command is invented, no secret is set. Repository
// text never reaches the recipe beyond names and numbers checked here (S-23).

/** The compose files a cell looks for, in its order (apps/runtime-cell/internal/compose DefaultFiles). */
export const INFERENCE_COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'] as const;
export type InferenceComposeFile = (typeof INFERENCE_COMPOSE_FILES)[number];
export const INFERENCE_DOCKERFILE = 'Dockerfile';
export const INFERENCE_PACKAGE_JSON = 'package.json';
/** Each file read for the inference is at most this size. */
export const INFERENCE_MAX_BYTES = 65_536;

export interface InferenceFiles {
    /** The first compose file found, in the cell's order. */
    compose?: { path: InferenceComposeFile; text: string };
    /** The root Dockerfile, when there is one. */
    dockerfile?: string;
    /** The root package.json, read only when there is no compose file. */
    packageJson?: string;
}

export type RecipeInference =
    | {
          status: 'inferred';
          /** The recipe text: deterministic for the same files, so two setups of one commit share its digest. */
          content: string;
          source: 'compose' | 'dockerfile';
          public: string;
          port: number;
          health?: string;
          /** Compose variables given a test value. */
          env: string[];
          /** Required compose variables left out: they look like secrets or control what runs, which a recipe never sets. */
          skippedEnv: string[];
      }
    | { status: 'not_inferred'; reason: RecipeInferenceGap; message: string };

// Compose service names (and what the catalog accepts as one).
const SERVICE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const HEALTH_PATH = /^\/[A-Za-z0-9._~/-]{0,200}$/;
// The cell refuses these names in services.compose.env (apps/runtime-cell/internal/recipe/validate.go).
export const SECRET_NAME = /(SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIAL)/i;
export const CONTROL_ENV =
    /^(?:PATH|IFS|BASH_ENV|ENV|PROMPT_COMMAND|SHELLOPTS|BASHOPTS|NODE_OPTIONS|NODE_PATH|PYTHONSTARTUP|PYTHONPATH|PYTHONHOME|PERL5OPT|PERL5LIB|PERLLIB|RUBYOPT|RUBYLIB|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|GCONV_PATH|(?:LD|DYLD|DOCKER|COMPOSE)_.*)$/i;

/** HTTP ports in the order an app usually listens on them; the earlier wins the public service. */
const HTTP_PORTS = [3000, 8080, 80, 8000, 5000, 4000, 8081, 3001, 8888, 9000, 5173, 4200];
const GRPC_PORTS = new Set([50051]);
/** Ports of infrastructure the probes cannot call as http, and TLS (the observer asks plain http). */
const NOT_HTTP_PORTS = new Set([443, 5432, 3306, 6379, 27017, 5672, 9229, 11211, 2181, 9092]);
const MAX_EXPOSE = 32;

const POSTGRES_IMAGES = new Set(['postgres', 'postgresql', 'postgis', 'timescaledb', 'timescaledb-ha', 'pgvector']);
const MYSQL_IMAGES = new Set(['mysql', 'mariadb', 'percona', 'percona-server']);
/** Infrastructure images: never the app, never exposed as http. */
const INFRA_IMAGES = new Set([
    'redis',
    'valkey',
    'keydb',
    'mongo',
    'mongodb',
    'rabbitmq',
    'memcached',
    'elasticsearch',
    'opensearch',
    'kafka',
    'cp-kafka',
    'zookeeper',
    'minio',
    'localstack',
    'mailhog',
    'mailpit',
    'smtp4dev',
    'nats',
    'etcd',
    'consul',
    'vault',
    'jaeger',
    'all-in-one',
    'otel-collector',
    'opentelemetry-collector',
    'opentelemetry-collector-contrib',
    'prometheus',
    'grafana',
    'adminer',
    'pgadmin4',
    'phpmyadmin',
    'mongo-express',
    'redis-commander',
    'dynamodb-local',
    'azurite',
    'clickhouse-server',
    'cassandra',
    'neo4j',
    'influxdb',
    'wiremock',
    'stripe-mock',
]);
/** Frameworks whose server listens on 3000 when nothing says otherwise. */
const PORT_3000_DEPENDENCIES = ['next', 'nuxt', '@nestjs/core', '@remix-run/serve'];

/**
 * Compose's own tags (docker compose 2.24+): `!override` replaces what an earlier file gave a key, `!reset` removes it.
 * Read as the value they carry (`!reset` as null when it is a scalar): without them the whole file would not parse.
 * composeServiceRoots still merges a service's code roots across files, so a service an overlay replaces keeps the
 * roots the earlier file gave it: they say where its code lives, which is what attribution needs.
 */
const COMPOSE_TAGS = (['!override', '!reset'] as const).flatMap((tagName) => [
    { ...yaml.mapTag, tagName },
    { ...yaml.seqTag, tagName },
    yaml.defineScalarTag(tagName, { resolve: (source: string) => (tagName === '!reset' ? null : source), identify: () => false }),
]);

// Compose files share blocks with anchors and `<<:` merge keys; YAML 1.2 scalars otherwise (`yes` stays a string).
const COMPOSE_SCHEMA = yaml.CORE_SCHEMA.withTags(yaml.mergeTag, ...COMPOSE_TAGS);

/**
 * Marks what `!override` gave, for composeServiceRoots alone: Compose then replaces the earlier files' value whole
 * instead of merging it key by key, so an earlier `build.dockerfile` must not carry over. A tagged map keeps its keys;
 * a tagged scalar is read as the build it can only be there (its context).
 */
const OVERRIDDEN = Symbol('compose !override');
const isOverridden = (v: unknown): boolean => !!v && typeof v === 'object' && OVERRIDDEN in v;
const ROOTS_SCHEMA = yaml.CORE_SCHEMA.withTags(
    yaml.mergeTag,
    ...COMPOSE_TAGS.filter((t) => t.tagName !== '!override' || t.nodeKind === 'sequence'),
    yaml.defineMappingTag('!override', { ...yaml.mapTag, finalize: (m: Record<string, unknown>) => Object.defineProperty(m, OVERRIDDEN, { value: true }) }),
    yaml.defineScalarTag('!override', { resolve: (source: string) => ({ context: source, [OVERRIDDEN]: true }), identify: () => false }),
);

/**
 * A dev compose file reuses its anchors more than UNTRUSTED_YAML's twenty times (one `<<: *env` per service). The loader
 * keeps an alias as a reference, and composeServiceRoots reads only each service's `build` and `volumes`, never walking
 * the whole document, so a higher bound here cannot expand an alias chain.
 */
const COMPOSE_ROOTS_YAML = { ...UNTRUSTED_YAML, maxAliases: 64 } as const;

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

const asPort = (v: unknown): number | undefined => {
    const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,5}$/.test(v.trim()) ? Number(v.trim()) : NaN;
    return Number.isInteger(n) && n >= 1 && n <= 65_535 ? n : undefined;
};

/** The container port of one compose `ports` or `expose` entry; udp and ranges are not callable. */
function containerPort(entry: unknown): number | undefined {
    if (isMap(entry)) return entry.protocol === 'udp' ? undefined : asPort(entry.target);
    if (typeof entry === 'number') return asPort(entry);
    if (typeof entry !== 'string') return undefined;
    const [spec, proto] = entry.trim().split('/');
    if (proto && proto !== 'tcp') return undefined;
    // HOST:CONTAINER, IP:HOST:CONTAINER or CONTAINER; the container side is last.
    return asPort(spec.split(':').pop());
}

const portRank = (port: number) => {
    const i = HTTP_PORTS.indexOf(port);
    return i >= 0 ? i : HTTP_PORTS.length + port / 65_536;
};

/** The last path segment of an image reference, without tag or digest: `bitnami/postgresql:15` → `postgresql`. */
const imageBase = (image: unknown) => (typeof image === 'string' ? (image.split('@')[0].split('/').pop() ?? '').split(':')[0].toLowerCase() : '');

/** A local http path in a healthcheck command or Dockerfile HEALTHCHECK, checked as a path. */
function healthPathIn(text: string, port?: number): string | undefined {
    const m = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::(\d{1,5}))?(\/[^\s"'`|;&)]*)?/.exec(text);
    if (!m) return undefined;
    if (port !== undefined && m[1] !== undefined && Number(m[1]) !== port) return undefined;
    const path = m[2] ?? '/';
    return HEALTH_PATH.test(path) ? path : undefined;
}

interface DockerfileFacts {
    ports: number[];
    health?: string;
}

/** EXPOSE, ENV PORT and HEALTHCHECK of the final stage. */
function readDockerfile(text: string): DockerfileFacts {
    const lines = text.replace(/\\\r?\n/g, ' ').split(/\r?\n/);
    let ports: number[] = [];
    let envPort: number | undefined;
    let health: string | undefined;
    for (const raw of lines) {
        const line = raw.trim();
        const m = /^([A-Za-z]+)\s+(.*)$/.exec(line);
        if (!m) continue;
        const [, instruction, args] = m;
        switch (instruction.toUpperCase()) {
            case 'FROM':
                ports = [];
                envPort = undefined;
                health = undefined;
                break;
            case 'EXPOSE':
                for (const a of args.split(/\s+/)) {
                    const p = containerPort(a);
                    if (p !== undefined && !ports.includes(p)) ports.push(p);
                }
                break;
            case 'ENV': {
                const port = /(?:^|\s)PORT(?:=|\s+)["']?(\d{1,5})["']?(?:\s|$)/.exec(args);
                if (port) envPort = asPort(port[1]);
                break;
            }
            case 'HEALTHCHECK':
                health = /^NONE\b/i.test(args) ? undefined : healthPathIn(args);
                break;
        }
    }
    if (!ports.length && envPort !== undefined) ports = [envPort];
    return { ports, ...(health ? { health } : {}) };
}

/** A port package.json names: `--port 4000`, `-p 4000` or `PORT=4000` in the start script, or a framework that defaults to 3000. */
function packageJsonPort(text: string | undefined): number | undefined {
    if (!text) return undefined;
    let pkg: unknown;
    try {
        pkg = JSON.parse(text);
    } catch {
        return undefined;
    }
    if (!isMap(pkg)) return undefined;
    const scripts = isMap(pkg.scripts) ? pkg.scripts : {};
    for (const name of ['start', 'start:prod', 'serve']) {
        const script = scripts[name];
        if (typeof script !== 'string') continue;
        const m = /(?:--port[= ]|\s-p\s+|\bPORT=)(\d{2,5})\b/.exec(script);
        const p = m ? asPort(m[1]) : undefined;
        if (p !== undefined) return p;
    }
    const deps = { ...(isMap(pkg.dependencies) ? pkg.dependencies : {}), ...(isMap(pkg.devDependencies) ? pkg.devDependencies : {}) };
    return PORT_3000_DEPENDENCIES.some((d) => d in deps) ? 3000 : undefined;
}

interface Entry {
    service: string;
    port: number;
    kind: ExposeKind;
}

/** A scalar written so YAML reads it back as the same string (a service named `true` or `1` stays a string). */
const scalar = (s: string) => (/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(s) && !/^(?:true|false|yes|no|on|off|null|y|n)$/i.test(s) ? s : JSON.stringify(s));

function render(input: { source: string; composeFile?: string; public: string; health?: string; env: Record<string, string>; expose: Entry[] }): string {
    const lines = [
        `# Kody Runtime recipe (docs §6), inferred by Kodus from ${input.source}.`,
        '# Every value was read from that file; env values are test values and name themselves.',
        'version: 1',
        'services:',
        '  compose:',
        ...(input.composeFile ? [`    files: [${input.composeFile}]`] : []),
        `    public: ${scalar(input.public)}`,
        ...(input.health ? [`    health: ${input.health}`] : []),
    ];
    const names = Object.keys(input.env).sort();
    if (names.length) lines.push('    env:', ...names.map((n) => `      ${n}: ${JSON.stringify(input.env[n])}`));
    lines.push('  expose:', ...input.expose.map((e) => `    - { service: ${scalar(e.service)}, port: ${e.port}, kind: ${e.kind} }`));
    return `${lines.join('\n')}\n`;
}

/** Variables compose refuses to start without (`${VAR:?msg}`, `${VAR?msg}`); `$$` is a literal dollar. */
function requiredComposeVariables(text: string): string[] {
    const names = new Set<string>();
    const re = /\$\{([A-Za-z_][A-Za-z0-9_]*):?\?/g;
    const unescaped = text.replace(/\$\$/g, '');
    for (let m = re.exec(unescaped); m; m = re.exec(unescaped)) names.add(m[1]);
    return [...names].sort();
}

const notInferred = (reason: RecipeInferenceGap, message: string): RecipeInference => ({ status: 'not_inferred', reason, message });

/** The recipe text, checked by the same parser the setup uses; a recipe Kodus cannot read back is never proposed. */
function finish(r: Extract<RecipeInference, { status: 'inferred' }>): RecipeInference {
    const parsed = parseRecipeSummary(r.content);
    if (!parsed.ok || parsed.recipe.public !== r.public)
        return notInferred('no_http_port', 'Kodus could not write a recipe it can read back from these files.');
    return r;
}

/** Whether a service's volumes bind a path of the repository (./site, ., src/), short or long syntax. */
function mountsRepository(volumes: unknown): boolean {
    if (!Array.isArray(volumes)) return false;
    const local = (src: unknown) => typeof src === 'string' && (src === '.' || src.startsWith('./') || (/^[A-Za-z0-9_][^:]*\//.test(src) && !src.startsWith('/')));
    return volumes.some((v) => (typeof v === 'string' ? local(v.split(':')[0]) : isMap(v) && (v.type === undefined || v.type === 'bind') && local(v.source)));
}

/** One compose service and the repository directories its code lives in (build context, its Dockerfile's directory, bind mounts). */
export interface ComposeServiceRoots {
    name: string;
    sourceRoots: string[];
}

export const COMPOSE_SERVICES_MAX = 64;
export const SOURCE_ROOTS_MAX = 8;
const SOURCE_ROOT_MAX_CHARS = 200;

/** A repository-relative directory from a compose path, or undefined: absolute, outside the repository, a URL, the root itself, or odd. Never the root: it would claim every file. */
function repoDirectory(raw: unknown, base = ''): string | undefined {
    if (typeof raw !== 'string' || !raw || raw.length > SOURCE_ROOT_MAX_CHARS || /[\\\0:$]/.test(raw)) return undefined;
    if (raw.startsWith('/') || raw.startsWith('~')) return undefined;
    const parts: string[] = [];
    for (const part of `${base}/${raw}`.split('/')) {
        if (part === '' || part === '.') continue;
        if (part === '..') {
            if (!parts.length) return undefined;
            parts.pop();
        } else parts.push(part);
    }
    const dir = parts.join('/');
    return dir && /^[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/.test(dir) && dir.length <= SOURCE_ROOT_MAX_CHARS ? dir : undefined;
}

const overlaps = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/**
 * The mounts that say where a service's own code lives. A service built from a directory of the repository (its build
 * context) owns what it builds: a bind of a directory outside its build (a dev mount of shared `libs`) is code other
 * services build too, so it is not this service's, and claiming it would blame a service that did not boot for a shared
 * change. Such a mount stays when another service builds that directory: the service runs that code too, so a change
 * there is not the other service's alone. A service built from the repository root (no context directory, its Dockerfile
 * maybe in a subfolder) builds the whole repository: every mount is its own, the Dockerfile's directory says nothing.
 */
const ownMounts = (e: ServiceDirs, otherBuilds: readonly string[]): string[] =>
    e.contexts.size
        ? [...e.mounts].filter((m) => [...e.build].some((b) => m === b || m.startsWith(`${b}/`)) || otherBuilds.some((b) => overlaps(m, b)))
        : [...e.mounts];

/** build: the context and Dockerfile directories; contexts: the context directories alone (none for the repository root). */
interface ServiceDirs {
    build: Set<string>;
    contexts: Set<string>;
    mounts: Set<string>;
}

/** A service's `build` as the compose files merged so far give it: Compose merges `build` key by key across files. */
interface BuildKeys {
    context?: unknown;
    dockerfile?: unknown;
}

/**
 * The build after a later file's `build`: a string is its context; a map sets only the keys it gives, so a later
 * `build: { target: dev }` or `build: { dockerfile: Dockerfile.dev }` keeps the earlier context; `!reset` (null) clears it,
 * and `!override` (on the build or on the whole service) replaces it, keeping nothing of the earlier files.
 */
function mergedBuild(earlier: BuildKeys | undefined, later: unknown): BuildKeys {
    if (typeof later === 'string') return { ...earlier, context: later };
    if (!isMap(later)) return {};
    if (isOverridden(later)) return { context: later.context, dockerfile: later.dockerfile };
    return {
        context: 'context' in later ? later.context : earlier?.context,
        dockerfile: 'dockerfile' in later ? later.dockerfile : earlier?.dockerfile,
    };
}

/** The build and context directories of a merged build: its context, and the Dockerfile's folder resolved from it. */
function buildDirs(build: BuildKeys): { build: Set<string>; contexts: Set<string> } {
    const dirs = { build: new Set<string>(), contexts: new Set<string>() };
    const ctxDir = repoDirectory(build.context);
    if (ctxDir) {
        dirs.build.add(ctxDir);
        dirs.contexts.add(ctxDir);
    }
    if (typeof build.dockerfile === 'string') {
        const file = repoDirectory(build.dockerfile, typeof build.context === 'string' && ctxDir !== undefined ? ctxDir : '');
        const dir = file?.includes('/') ? file.slice(0, file.lastIndexOf('/')) : undefined;
        if (dir && !dir.startsWith('.')) dirs.build.add(dir);
    }
    return dirs;
}

/**
 * Every service of these compose files (merged by name, a later file's `build` key by key as Compose does) with the directories of the
 * repository it runs code from, whether or not a profile switches it off. Paths are relative to the repository root, as the
 * cell resolves them. A root context contributes nothing. Undefined: a file that cannot be read, so no claim is made.
 */
export function composeServiceRoots(files: ReadonlyArray<{ path: string; text: string }>): ComposeServiceRoots[] | undefined {
    const merged = new Map<string, ServiceDirs>();
    const builds = new Map<string, BuildKeys>();
    for (const file of files) {
        // A file YAML cannot parse throws: the caller (compose-services.reader.ts) logs it and records no services.
        const doc: unknown = yaml.load(file.text, { ...COMPOSE_ROOTS_YAML, schema: ROOTS_SCHEMA });
        if (!isMap(doc) || !isMap(doc.services)) continue;
        for (const [name, raw] of Object.entries(doc.services)) {
            if (!SERVICE.test(name) || !isMap(raw)) continue;
            const entry = merged.get(name) ?? { build: new Set<string>(), contexts: new Set<string>(), mounts: new Set<string>() };
            merged.set(name, entry);
            if (raw.build !== undefined) {
                const build = mergedBuild(isOverridden(raw) ? undefined : builds.get(name), raw.build);
                builds.set(name, build);
                Object.assign(entry, buildDirs(build));
            }
            if (Array.isArray(raw.volumes)) {
                for (const v of raw.volumes) {
                    const src = typeof v === 'string' ? v.split(':')[0] : isMap(v) && (v.type === undefined || v.type === 'bind') ? v.source : undefined;
                    if (typeof src !== 'string' || !(src.startsWith('./') || src === '.')) continue;
                    const dir = repoDirectory(src);
                    if (dir) entry.mounts.add(dir);
                }
            }
        }
    }
    const entries = [...merged.entries()].slice(0, COMPOSE_SERVICES_MAX);
    const otherBuilds = (name: string) => entries.flatMap(([other, e]) => (other === name ? [] : [...e.build]));
    return entries.map(([name, e]) => ({ name, sourceRoots: [...new Set([...e.build, ...ownMounts(e, otherBuilds(name))])].sort().slice(0, SOURCE_ROOTS_MAX) }));
}

function fromCompose(file: InferenceComposeFile, text: string, dockerfile: DockerfileFacts | undefined): RecipeInference {
    let doc: unknown;
    try {
        doc = yaml.load(text, { ...UNTRUSTED_YAML, schema: COMPOSE_SCHEMA });
    } catch {
        return notInferred('compose_unreadable', `${file} is not YAML Kodus can read, so no recipe was inferred from it.`);
    }
    const services = isMap(doc) && isMap(doc.services) ? doc.services : undefined;
    if (!services || !Object.keys(services).length) return notInferred('compose_unreadable', `${file} has no services, so no recipe was inferred from it.`);

    const databases: Entry[] = [];
    const apps: Array<Entry & { builds: boolean; order: number; health?: string }> = [];
    Object.entries(services).forEach(([name, raw], order) => {
        if (!SERVICE.test(name) || !isMap(raw)) return;
        // A service under a profile does not start with a plain `compose up`.
        if (Array.isArray(raw.profiles) && raw.profiles.length) return;
        const base = imageBase(raw.image);
        if (POSTGRES_IMAGES.has(base)) return void databases.push({ service: name, port: 5432, kind: 'postgres' });
        if (MYSQL_IMAGES.has(base)) return void databases.push({ service: name, port: 3306, kind: 'mysql' });
        if (INFRA_IMAGES.has(base)) return;
        // Runs the repository's code: built from it, or a published image (nginx, a runtime) serving a path of it.
        const builds = raw.build !== undefined || mountsRepository(raw.volumes);
        const buildsRoot =
            raw.build === '.' ||
            raw.build === './' ||
            (isMap(raw.build) &&
                [undefined, '.', './'].includes(raw.build.context as string) &&
                [undefined, 'Dockerfile'].includes(raw.build.dockerfile as string));
        let ports = [...(Array.isArray(raw.ports) ? raw.ports : []), ...(Array.isArray(raw.expose) ? raw.expose : [])]
            .map(containerPort)
            .filter((p): p is number => p !== undefined);
        // A service built from the root Dockerfile with no ports in the compose: the Dockerfile's EXPOSE.
        if (!ports.length && buildsRoot && dockerfile) ports = dockerfile.ports;
        const callable = [...new Set(ports)].filter((p) => !NOT_HTTP_PORTS.has(p));
        const grpc = callable.find((p) => GRPC_PORTS.has(p));
        const http = callable.filter((p) => !GRPC_PORTS.has(p)).sort((a, b) => portRank(a) - portRank(b))[0];
        const hc = isMap(raw.healthcheck) && raw.healthcheck.disable !== true ? raw.healthcheck.test : undefined;
        const hcText = Array.isArray(hc) ? hc.filter((x) => typeof x === 'string').join(' ') : typeof hc === 'string' ? hc : '';
        if (http !== undefined) {
            const health = (hcText && healthPathIn(hcText, http)) || (buildsRoot ? dockerfile?.health : undefined);
            apps.push({ service: name, port: http, kind: 'http', builds, order, ...(health ? { health } : {}) });
        }
        if (grpc !== undefined) apps.push({ service: name, port: grpc, kind: 'grpc', builds, order });
    });

    // The public service: an http service built from the repository first, then the usual app port, then compose order.
    const candidates = apps
        .filter((a) => a.kind === 'http')
        .sort((a, b) => Number(b.builds) - Number(a.builds) || portRank(a.port) - portRank(b.port) || a.order - b.order);
    const pub = candidates[0];
    if (!pub) return notInferred('no_http_port', `No service in ${file} declares an HTTP port Kodus can call (ports or expose), so no recipe was inferred.`);
    // Booting a published image answers the health check without the commit's code: every Run would test the release
    // and report no regressions. Not inferring is the honest answer; a recipe naming a compose file that builds it is the fix.
    if (!pub.builds) {
        return notInferred(
            'published_image',
            `${pub.service} in ${file} runs a published image instead of building the repository, so a pull request's code would never run. Add a recipe that names a compose file (or profile) building it.`,
        );
    }

    const env: Record<string, string> = {};
    const skippedEnv: string[] = [];
    for (const name of requiredComposeVariables(text)) {
        if (!ENV_NAME.test(name) || SECRET_NAME.test(name) || CONTROL_ENV.test(name)) skippedEnv.push(name);
        else env[name] = testValueFor(name);
    }
    const rest = [...apps.filter((a) => a !== pub).sort((a, b) => a.order - b.order), ...databases];
    const expose: Entry[] = [pub, ...rest].slice(0, MAX_EXPOSE).map(({ service, port, kind }) => ({ service, port, kind }));
    return finish({
        status: 'inferred',
        content: render({ source: file, composeFile: file, public: pub.service, ...(pub.health ? { health: pub.health } : {}), env, expose }),
        source: 'compose',
        public: pub.service,
        port: pub.port,
        ...(pub.health ? { health: pub.health } : {}),
        env: Object.keys(env).sort(),
        skippedEnv,
    });
}

/**
 * The recipe Kodus can write from these files, or why it cannot. A compose
 * file wins; with only a Dockerfile the recipe exposes one service, `app`,
 * which is the name the cell gives the one-service project it builds from the
 * Dockerfile (it names it after the first exposed service).
 */
export function inferRecipe(files: InferenceFiles): RecipeInference {
    const dockerfile = files.dockerfile !== undefined ? readDockerfile(files.dockerfile) : undefined;
    if (files.compose) return fromCompose(files.compose.path, files.compose.text, dockerfile);
    if (!dockerfile) {
        return notInferred('no_build_files', 'There is no compose file and no Dockerfile at the repository root, so Kodus has nothing to infer a recipe from.');
    }
    const port = dockerfile.ports.filter((p) => !NOT_HTTP_PORTS.has(p)).sort((a, b) => portRank(a) - portRank(b))[0] ?? packageJsonPort(files.packageJson);
    if (port === undefined) {
        return notInferred(
            'no_http_port',
            'The Dockerfile has no EXPOSE or ENV PORT and package.json names no port, so Kodus cannot tell where the app listens.',
        );
    }
    const fromPackage = !dockerfile.ports.some((p) => p === port);
    return finish({
        status: 'inferred',
        content: render({
            source: fromPackage ? 'Dockerfile and package.json' : 'Dockerfile',
            public: 'app',
            ...(dockerfile.health ? { health: dockerfile.health } : {}),
            env: {},
            expose: [{ service: 'app', port, kind: 'http' }],
        }),
        source: 'dockerfile',
        public: 'app',
        port,
        ...(dockerfile.health ? { health: dockerfile.health } : {}),
        env: [],
        skippedEnv: [],
    });
}
