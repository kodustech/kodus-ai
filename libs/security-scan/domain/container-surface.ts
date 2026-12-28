import * as yaml from 'js-yaml';
import { aiServer, type AiServer } from './ai-servers';
import { isDevPlace } from './dev-place';

/**
 * How a repository runs its containers: Dockerfiles, Compose files and
 * Kubernetes manifests, read as text and parsed as data, never built or
 * applied. Like agent-surface.ts, a risk carries only our wording, a path,
 * a line and names that pass `named`, never free text from the file.
 */
export type ContainerRule =
    | 'container-privileged'
    | 'container-docker-socket'
    | 'container-host-namespace'
    | 'container-host-path'
    | 'container-capabilities'
    | 'container-privilege-escalation'
    | 'container-runs-as-root'
    | 'container-no-limits'
    | 'container-ai-server-open'
    | 'dockerfile-remote-script'
    | 'dockerfile-add-url';

export type ContainerRisk = {
    rule: ContainerRule;
    severity: 'critical' | 'high' | 'medium' | 'low';
    path: string;
    line?: number;
    /** A workload, service or container name, only when it passes `named`. */
    name?: string;
    /** Facts the fix depends on, in our words. */
    facts?: string[];
};

/** An image a Compose service or a Kubernetes container runs. */
export type ImageUse = { name: string; line?: number };

export const DOCKERFILE = /(^|\/)Dockerfile(\.[^/]*)?$/;
export const COMPOSE = /(^|\/)(docker-)?compose(\.[\w-]+)?\.ya?ml$/;

const named = (s: unknown): string | undefined =>
    typeof s === 'string' && /^[\w@./:+-]{1,100}$/.test(s) ? s : undefined;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const lineAt = (body: string, index: number) =>
    body.slice(0, index).split('\n').length;

/**
 * The first match at or after `from` and before `to`, as a 1-based line of
 * `body`.
 */
function lineOf(
    body: string,
    needle: RegExp,
    from = 0,
    to = body.length,
): number | undefined {
    const re = new RegExp(needle.source, needle.flags.replace('g', '') + 'g');
    re.lastIndex = from;
    const m = re.exec(body);
    return m && m.index < to ? lineAt(body, m.index) : undefined;
}

const indentOf = (line: string) => /^ */.exec(line)![0].length;
const blank = (line: string) => /^\s*(#.*)?$/.test(line);

/**
 * Where a Compose service sits in its document, by structure: the key `id`
 * at the indent of the first service under the top-level `services:`, and
 * its block up to the next line at that indent or less. A free-text search
 * for the id also finds it in another service's depends_on, a volume name or
 * an environment key, which put its lines on the wrong service. Undefined
 * when it cannot be told apart (flow style, tabs), never another service.
 */
export function serviceBlock(
    text: string,
    id: string,
): { from: number; to: number; childIndent?: number } | undefined {
    const lines = text.split('\n');
    const offsets: number[] = [];
    let at = 0;
    for (const l of lines) {
        offsets.push(at);
        at += l.length + 1;
    }
    const top = lines.findIndex((l) => /^services\s*:\s*(#.*)?$/.test(l));
    if (top < 0) return undefined;
    let serviceIndent: number | undefined;
    const key = new RegExp(
        '^(?:' +
            escape(id) +
            "|'" +
            escape(id) +
            '\'|"' +
            escape(id) +
            '")\\s*:',
    );
    for (let i = top + 1; i < lines.length; i++) {
        const l = lines[i].replace(/\r$/, '');
        if (blank(l)) continue;
        const indent = indentOf(l);
        if (indent === 0) return undefined;
        serviceIndent ??= indent;
        if (indent !== serviceIndent || !key.test(l.slice(indent))) continue;
        let end = i + 1;
        let childIndent: number | undefined;
        for (; end < lines.length; end++) {
            const n = lines[end].replace(/\r$/, '');
            if (blank(n)) continue;
            if (indentOf(n) <= serviceIndent) break;
            childIndent ??= indentOf(n);
        }
        return {
            from: offsets[i],
            to: end < lines.length ? offsets[end] : text.length,
            childIndent,
        };
    }
    return undefined;
}

const searchFrom = (text: string, re: RegExp, from: number) => {
    const g = new RegExp(re.source, re.flags.replace('g', '') + 'g');
    g.lastIndex = from;
    const m = g.exec(text);
    return m ? m.index : -1;
};

// Capabilities that give a container control over the host or its network.
const CAPABILITIES = new Set([
    'ALL',
    'SYS_ADMIN',
    'SYS_PTRACE',
    'SYS_MODULE',
    'SYS_RAWIO',
    'NET_ADMIN',
    'DAC_READ_SEARCH',
    'BPF',
]);
// Host paths that expose the host itself when mounted.
const SENSITIVE =
    /^\/(etc|proc|sys|root|boot|dev|home|var\/lib\/docker|var\/lib\/kubelet|var\/run|run)?\/?$|^\/(etc|proc|sys|root|boot|var\/lib\/docker|var\/lib\/kubelet)\//;
const SOCKET = /(^|\/)(docker|containerd|crio)\.sock$/;

// Official images whose entrypoint switches to their own user (gosu, su-exec)
// before the service starts: no USER is the documented way to run them.
const DROPS_ROOT =
    /^(docker\.io\/)?(library\/)?(postgres|mysql|mariadb|mongo|redis|valkey|rabbitmq|elasticsearch|memcached|openbao\/openbao|hashicorp\/vault)(:|@|$)/;

const MAX = 100;

/**
 * `curl … | sh`, read one pipe stage at a time: a single pattern over a line
 * full of downloads takes time that grows with its square, and the line is
 * whatever the repository says.
 */
function pipesDownloadToShell(command: string): boolean {
    // Text that is only printed runs nothing, unless the print is itself piped.
    const run = command.replace(
        /\b(echo|printf)(\s+-\w+)?\s+'[^']*'(?=\s*(?:$|[;&>]))/g,
        '$1',
    );
    return run.split(/[;&]/).some((part) => {
        const stages = part.split('|');
        return stages.some(
            (stage, i) =>
                i > 0 &&
                /^\s*(sudo\s+)?(\S*\/)?(ba|z|da|a)?sh\b/.test(stage) &&
                /\b(curl|wget)\b/.test(stages[i - 1]),
        );
    });
}

export function containerRisks(
    path: string,
    body: string,
): { risks: ContainerRisk[]; images: ImageUse[]; unparsed?: true } {
    const out = {
        risks: [] as ContainerRisk[],
        images: [] as ImageUse[],
        unparsed: undefined as true | undefined,
    };
    try {
        if (DOCKERFILE.test(path)) dockerfile(path, body, out.risks);
        else if (/\.ya?ml$/.test(path)) {
            // Each document with its offset, so a line points into it.
            const docs: { text: string; offset: number }[] = [];
            const sep = /^---[^\n]*$/gm;
            let start = 0;
            for (const m of body.matchAll(sep)) {
                docs.push({ text: body.slice(start, m.index), offset: start });
                start = m.index + m[0].length;
            }
            docs.push({ text: body.slice(start), offset: start });
            const net: Exposure = { workloads: [], services: [] };
            for (const { text, offset } of docs.slice(0, 200)) {
                let doc: any;
                try {
                    doc = yaml.load(text, { json: true, schema: SCHEMA });
                } catch {
                    out.unparsed = true;
                    continue;
                }
                const at = (needle: RegExp, from = 0, to = text.length) => {
                    const line = lineOf(text, needle, from, to);
                    return line && line + lineAt(body, offset) - 1;
                };
                if (COMPOSE.test(path) && doc?.services)
                    compose(path, doc, text, at, out);
                else manifest(path, doc, text, at, out, 0, net);
            }
            openWorkloads(path, net, out.risks);
        }
    } catch {
        // A file that does not parse tells nothing; the inventory names it.
        out.unparsed = true;
    }
    out.risks = out.risks.slice(0, MAX);
    out.images = out.images.slice(0, MAX);
    return out;
}

function dockerfile(path: string, body: string, risks: ContainerRisk[]) {
    // Instructions with their first physical line, continuations joined.
    const instructions: { text: string; line: number }[] = [];
    let current: { text: string; line: number } | undefined;
    body.split('\n').forEach((raw, i) => {
        const text = raw.replace(/\r$/, '');
        if (!current) {
            if (/^\s*(#|$)/.test(text)) return;
            current = { text: '', line: i + 1 };
        } else if (/^\s*#/.test(text)) return;
        const more = /\\\s*$/.test(text);
        current.text += ' ' + text.replace(/\\\s*$/, '');
        if (!more) {
            instructions.push(current);
            current = undefined;
        }
    });
    if (current) instructions.push(current);

    // Which user each stage ends with; a stage built FROM another inherits it.
    const stages = new Map<string, string | undefined>();
    let user: string | undefined;
    let stage: string | undefined;
    let base = '';
    let fromLine = 0;
    for (const { text, line } of instructions.slice(0, 2000)) {
        const [, op = '', rest = ''] =
            /^\s*(\w+)\s*(.*)$/.exec(text.trim()) ?? [];
        switch (op.toUpperCase()) {
            case 'FROM': {
                const m =
                    /^(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i.exec(
                        rest,
                    );
                base = (m?.[1] ?? '').toLowerCase();
                user = stages.get(base);
                fromLine = line;
                stage = m?.[2]?.toLowerCase();
                if (stage) stages.set(stage, user);
                break;
            }
            case 'USER':
                user = rest.trim().split(/[:\s]/)[0];
                if (stage) stages.set(stage, user);
                break;
            case 'RUN':
                if (pipesDownloadToShell(rest))
                    risks.push({
                        rule: 'dockerfile-remote-script',
                        severity: 'medium',
                        path,
                        line,
                    });
                break;
            case 'ADD':
                if (
                    /(^|\s)https?:\/\//i.test(rest) &&
                    !/--checksum=/.test(rest)
                )
                    risks.push({
                        rule: 'dockerfile-add-url',
                        severity: 'low',
                        path,
                        line,
                    });
                break;
        }
    }
    // Only the final stage runs. Images built to run as non-root say so.
    if (
        fromLine &&
        base !== 'scratch' &&
        !/nonroot|rootless/.test(base) &&
        !DROPS_ROOT.test(base) &&
        (user === undefined || user === 'root' || user === '0')
    )
        risks.push({
            rule: 'container-runs-as-root',
            // A dev or fixture image is still worth a line, not a warning.
            severity: isDevPlace(path) ? 'low' : 'medium',
            path,
            line: fromLine,
            facts: [user ? 'USER is root' : 'no USER in the final stage'],
        });
}

type At = (needle: RegExp, from?: number, to?: number) => number | undefined;
type Out = { risks: ContainerRisk[]; images: ImageUse[] };
/** AI servers a manifest runs and the Services of the same file. */
type Exposure = {
    workloads: {
        ai: AiServer;
        labels: Record<string, unknown>;
        namespace: unknown;
        name: string;
        line?: number;
        /** Opened on the node by the pod itself. */
        onNode?: string;
    }[];
    services: any[];
};

/**
 * Whether a Compose port is published on every network interface. A bind
 * address that is a variable with no default is not known, so it is not said.
 */
function publishedEverywhere(port: unknown): boolean {
    const everywhere = (ip: string) => /^(0\.0\.0\.0|\[?::\]?|)$/.test(ip);
    if (typeof port === 'number') return true;
    if (port && typeof port === 'object') {
        const { target, host_ip: ip = '' } = port as Record<string, unknown>;
        return target !== undefined && everywhere(withDefaults(String(ip)));
    }
    if (typeof port !== 'string') return false;
    // [ip:][host:]container[/protocol]; the last two never hold an address.
    const m = /^(?:(.*):)?([^:]*):([^:]+)$/.exec(withDefaults(port));
    return m ? everywhere(m[1] ?? '') : /^[\d-]+(\/\w+)?$/.test(port);
}
const withDefaults = (s: string) =>
    s.replace(/\$\{\w+:?-([^}]*)\}/g, '$1').trim();

function openWorkloads(path: string, net: Exposure, risks: ContainerRisk[]) {
    // By one label each selects: a file may hold thousands of both.
    const open = new Map<string, any[]>();
    const labelKey = (namespace: unknown, k: string, v: unknown) =>
        JSON.stringify([namespace ?? 'default', k, v]);
    for (const s of net.services) {
        const [first] = Object.entries(s.spec?.selector ?? {});
        if (!first || !(s.spec.type === 'NodePort' || publicLoadBalancer(s)))
            continue;
        const key = labelKey(s.metadata?.namespace, ...first);
        open.set(key, [...(open.get(key) ?? []), s]);
    }
    for (const w of net.workloads) {
        const candidates = Object.entries(w.labels).flatMap(
            ([k, v]) => open.get(labelKey(w.namespace, k, v)) ?? [],
        );
        const reached = candidates.find((s) => {
            const selector = Object.entries(s.spec?.selector ?? {});
            return selector.every(([k, v]) => w.labels[k] === v);
        });
        const balanced = reached?.spec.type === 'LoadBalancer';
        const how = reached
            ? balanced
                ? 'a load balancer sends outside traffic to it'
                : 'a NodePort opens it on every node'
            : w.onNode;
        if (!how) continue;
        risks.push({
            rule: 'container-ai-server-open',
            severity: isDevPlace(path) ? 'low' : balanced ? 'high' : 'medium',
            path,
            line: w.line,
            name: w.name,
            facts: [w.ai.product, how, w.ai.why],
        });
    }
}

/** A LoadBalancer Service with nothing in it that keeps it private. */
function publicLoadBalancer(s: any): boolean {
    if (s.spec?.type !== 'LoadBalancer') return false;
    const ranges = s.spec.loadBalancerSourceRanges;
    if (Array.isArray(ranges) && ranges.length)
        return ranges.some((r: unknown) => r === '0.0.0.0/0' || r === '::/0');
    return !Object.entries(s.metadata?.annotations ?? {}).some(
        ([k, v]) =>
            /internal/i.test(k + ' ' + String(v)) &&
            !/^(false|internet-facing)$/i.test(String(v)),
    );
}

/**
 * Compose's own tags: `!override` replaces what another file says and
 * `!reset` clears it. Without them the parser refuses the whole file.
 */
const SCHEMA = yaml.CORE_SCHEMA.withTags(
    ...['!override', '!reset'].flatMap((tagName) => [
        { ...yaml.mapTag, tagName },
        { ...yaml.seqTag, tagName },
        yaml.defineScalarTag(tagName, {
            resolve: (source: string) => (tagName === '!reset' ? null : source),
            identify: () => false,
        }),
    ]),
);

/**
 * js-yaml 5 leaves a `<<` merge key as a plain key, so a service that
 * inherits `build`, `privileged` or `user` through an anchor would look
 * empty. Merge it here: the service's own keys win, as in the YAML spec.
 */
function mergeKeys(svc: any, depth = 0): any {
    if (!svc || typeof svc !== 'object' || Array.isArray(svc)) return svc;
    if (!('<<' in svc)) return svc;
    const { '<<': from, ...own } = svc;
    if (depth >= 4) return own;
    const sources = (Array.isArray(from) ? from : [from]).slice(0, 10);
    let merged: Record<string, unknown> = {};
    // Earlier sources win over later ones; the service's own keys win over all.
    for (const src of [...sources].reverse()) {
        if (src && typeof src === 'object' && !Array.isArray(src))
            merged = { ...merged, ...mergeKeys(src, depth + 1) };
    }
    return { ...merged, ...own };
}

function compose(path: string, doc: any, text: string, at: At, out: Out) {
    if (typeof doc.services !== 'object') return;
    for (const [id, raw] of Object.entries<any>(doc.services).slice(0, 100)) {
        if (!raw || typeof raw !== 'object') continue;
        const svc = mergeKeys(raw);
        const name = named(id);
        // The service's own lines only: never another service's.
        const block = serviceBlock(text, id);
        const line = (key: string) =>
            block &&
            (at(
                new RegExp(
                    '^ {' + (block.childIndent ?? 1) + '}' + key + '\\s*:',
                    'm',
                ),
                block.from,
                block.to,
            ) ??
                // Not set in the block (an anchor, a default): the service line.
                at(/^[^\n]*$/m, block.from, block.to));
        const push = (
            rule: ContainerRule,
            severity: ContainerRisk['severity'],
            key: string,
            facts?: string[],
        ) =>
            out.risks.push({
                rule,
                severity,
                path,
                line: line(key),
                name,
                facts,
            });
        // With build (or pull_policy never/build), image: only names what
        // Compose builds here: nothing pulled, so nothing to pin.
        const builtHere =
            svc.build !== undefined ||
            svc.pull_policy === 'never' ||
            svc.pull_policy === 'build';
        if (typeof svc.image === 'string' && named(svc.image) && !builtHere)
            out.images.push({ name: svc.image, line: line('image') });
        const ai = aiServer({
            image: svc.image,
            args: [svc.entrypoint, svc.command],
            env: svc.environment,
            moreEnv: svc.env_file !== undefined,
        });
        const shared = svc.network_mode === 'host';
        if (
            ai &&
            (shared ||
                (Array.isArray(svc.ports) &&
                    svc.ports.some(publishedEverywhere)))
        )
            push(
                'container-ai-server-open',
                isDevPlace(path) ? 'low' : 'medium',
                shared ? 'network_mode' : 'ports',
                [
                    ai.product,
                    shared
                        ? "it uses the host's network"
                        : 'its port is published on every network interface',
                    ai.why,
                ],
            );
        if (svc.privileged === true)
            push('container-privileged', 'high', 'privileged');
        for (const key of ['network_mode', 'pid', 'ipc'])
            if (svc[key] === 'host')
                push('container-host-namespace', 'medium', key, [
                    key + ': host',
                ]);
        const caps = (Array.isArray(svc.cap_add) ? svc.cap_add : [])
            .map((c: unknown) => String(c).toUpperCase().replace(/^CAP_/, ''))
            .filter((c: string) => CAPABILITIES.has(c));
        if (caps.length)
            push('container-capabilities', 'medium', 'cap_add', caps);
        if (svc.user === 'root' || svc.user === '0' || svc.user === 0)
            push(
                'container-runs-as-root',
                isDevPlace(path) ? 'low' : 'medium',
                'user',
                ['user: root'],
            );
        for (const v of Array.isArray(svc.volumes) ? svc.volumes : []) {
            const source =
                typeof v === 'string'
                    ? v.split(':')[0]
                    : v?.type === 'bind'
                      ? v.source
                      : undefined;
            if (typeof source !== 'string') continue;
            if (SOCKET.test(source))
                push('container-docker-socket', 'high', 'volumes', [
                    'mounts the container runtime socket',
                ]);
            else if (SENSITIVE.test(source))
                push('container-host-path', 'medium', 'volumes', [
                    'mounts ' + (named(source) ?? 'a host path'),
                ]);
        }
    }
}

const WORKLOADS = new Set([
    'Pod',
    'Deployment',
    'StatefulSet',
    'DaemonSet',
    'ReplicaSet',
    'Job',
    'CronJob',
]);

function manifest(
    path: string,
    doc: any,
    text: string,
    at: At,
    out: Out,
    depth: number,
    net: Exposure,
) {
    if (!doc || typeof doc !== 'object' || depth > 2) return;
    if (doc.kind === 'List' && Array.isArray(doc.items)) {
        for (const item of doc.items.slice(0, 200))
            manifest(path, item, text, at, out, depth + 1, net);
        return;
    }
    if (doc.kind === 'Service') {
        net.services.push(doc);
        return;
    }
    if (!WORKLOADS.has(doc.kind)) return;
    const pod =
        doc.kind === 'Pod'
            ? doc.spec
            : doc.kind === 'CronJob'
              ? doc.spec?.jobTemplate?.spec?.template?.spec
              : doc.spec?.template?.spec;
    if (!pod || typeof pod !== 'object') return;
    const workload = named(doc.metadata?.name);
    const name = workload ? doc.kind + '/' + workload : doc.kind;
    const start = Math.max(
        0,
        workload
            ? text.search(
                  new RegExp(
                      '^[ \\t]*name[ \\t]*:[ \\t]*["\']?' + escape(workload),
                      'm',
                  ),
              )
            : 0,
    );
    const key = (k: string, from = start) =>
        at(new RegExp('^[ \\t]*(?:-[ \\t]*)?' + k + '[ \\t]*:', 'm'), from) ??
        at(/^\s*kind\s*:/m);
    const push = (
        rule: ContainerRule,
        severity: ContainerRisk['severity'],
        line: number | undefined,
        facts?: string[],
    ) => out.risks.push({ rule, severity, path, line, name, facts });

    for (const k of ['hostNetwork', 'hostPID', 'hostIPC'])
        if (pod[k] === true)
            push('container-host-namespace', 'medium', key(k), [k + ': true']);
    for (const v of Array.isArray(pod.volumes) ? pod.volumes : []) {
        const p = v?.hostPath?.path;
        if (typeof p !== 'string') continue;
        if (SOCKET.test(p))
            push('container-docker-socket', 'high', key('hostPath'), [
                'mounts the container runtime socket',
            ]);
        else
            push('container-host-path', 'medium', key('hostPath'), [
                'mounts ' + (named(p) ?? 'a host path'),
            ]);
    }
    const podRoot =
        pod.securityContext?.runAsUser === 0 ||
        pod.securityContext?.runAsNonRoot === false;
    if (podRoot)
        push('container-runs-as-root', 'medium', key('securityContext'), [
            'pod securityContext runs as root',
        ]);

    const containers = [
        ...(Array.isArray(pod.initContainers) ? pod.initContainers : []),
        ...(Array.isArray(pod.containers) ? pod.containers : []),
    ].slice(0, 50);
    for (const c of containers) {
        if (!c || typeof c !== 'object') continue;
        const container = named(c.name);
        const facts = container ? ['container ' + container] : [];
        // From this workload's own lines on, so a container of the same name
        // in an earlier workload is not taken for this one.
        const found = container
            ? searchFrom(
                  text,
                  new RegExp(
                      '^[ \\t]*(?:-[ \\t]*)?name[ \\t]*:[ \\t]*["\']?' +
                          escape(container) +
                          '["\']?[ \\t\\r]*$',
                      'm',
                  ),
                  start,
              )
            : -1;
        const from = found < 0 ? start : found;
        if (typeof c.image === 'string' && named(c.image))
            out.images.push({ name: c.image, line: key('image', from) });
        const ai = aiServer({
            image: c.image,
            args: [c.command, c.args],
            env: c.env,
            moreEnv: c.envFrom !== undefined,
        });
        if (ai)
            net.workloads.push({
                ai,
                labels:
                    (doc.kind === 'Pod'
                        ? doc.metadata?.labels
                        : doc.spec?.template?.metadata?.labels) ?? {},
                namespace: doc.metadata?.namespace,
                name,
                line: key('image', from),
                onNode:
                    pod.hostNetwork === true
                        ? "it uses the node's network"
                        : Array.isArray(c.ports) &&
                            c.ports.some((p: any) => p?.hostPort)
                          ? 'a hostPort opens it on the node'
                          : undefined,
            });
        const sc = c.securityContext ?? {};
        if (sc.privileged === true)
            push(
                'container-privileged',
                'high',
                key('privileged', from),
                facts,
            );
        if (sc.allowPrivilegeEscalation === true)
            push(
                'container-privilege-escalation',
                'medium',
                key('allowPrivilegeEscalation', from),
                facts,
            );
        if (!podRoot && (sc.runAsUser === 0 || sc.runAsNonRoot === false))
            push(
                'container-runs-as-root',
                'medium',
                key('securityContext', from),
                facts,
            );
        const caps = (
            Array.isArray(sc.capabilities?.add) ? sc.capabilities.add : []
        )
            .map((x: unknown) => String(x).toUpperCase().replace(/^CAP_/, ''))
            .filter((x: string) => CAPABILITIES.has(x));
        if (caps.length)
            push(
                'container-capabilities',
                'medium',
                key('capabilities', from),
                [...facts, ...caps],
            );
        if (!c.resources?.limits?.memory)
            push('container-no-limits', 'low', key('image', from), facts);
    }
}
