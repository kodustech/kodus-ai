import type { ProviderErrorKind } from '@libs/runtime/fleet/provider-error';

// RECORDED FROM DOCS, AND FROM THE LIVE API WHERE NOTED.
//
// An agent37 Sandbox API that answers with the shapes documented on www.agent37.com/docs (instances create, get, list,
// edit, delete, stop, start, snapshot, exec; templates; billing; errors; read 2026-12-03). Seen on the live API
// (2026-12-03): create answers the instance object with `status: running`; `env` is absent from every read; a request to
// an instance URL where nothing listens answers 502 from agent37's edge. Specs only.

/** Not an agent37 key: the recorded API accepts only this placeholder. */
export const RECORDED_KEY = 'sk_live_RECORDED_FROM_DOCS_NOT_A_KEY';

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';

type Instance = {
    id: string;
    status: string;
    template: string;
    type: string;
    region: string;
    resources: { cpu: number; memory: number; disk: number };
    name: string | null;
    metadata: Record<string, string> | null;
    network: unknown;
    auto_sleep: boolean;
    idle_timeout_seconds: number;
    auto_delete_seconds: number | null;
    past_due: boolean;
    url: string;
    created: number;
};
type Answer = { status: number; body: unknown; headers?: Record<string, string> };

/** The documented Sandbox API error of each failure the conformance suite injects. */
export function recordedError(kind: ProviderErrorKind): Answer {
    const err = (status: number, code: string, headers: Record<string, string> = {}) => ({ status, body: { error: { code, message: 'recorded' } }, headers });
    switch (kind) {
        case 'throttled':
            return err(429, 'rate_limited', { 'retry-after': '30' });
        case 'quota_exceeded':
            return err(402, 'insufficient_balance');
        case 'capacity_unavailable':
            return err(503, 'no_capacity');
        case 'unauthorized':
            return err(401, 'invalid_api_key');
        case 'invalid_class':
            return err(400, 'invalid_request');
        case 'transient':
            return err(500, 'internal_error');
    }
}

export class RecordedAgent37 {
    readonly instances = new Map<string, Instance>();
    /** Env as stored by create and PATCH: write-only on the API, kept here so a spec can read what the VM would get. */
    readonly env = new Map<string, Record<string, string>>();
    readonly calls: Array<{ method: string; url: string; path: string; headers: Record<string, string>; body?: any }> = [];
    readonly templates = new Map<string, { name: string; status: string }>();
    /** Exec answers, by instance; default exit 0 with no output. */
    execAnswer: { exit_code: number; stdout: string; stderr: string } = { exit_code: 0, stdout: '', stderr: '' };
    /** GET /v1/billing as documented: topped up past $50 (200 GB awake at once). */
    billing: any = { balance_usd: 42.5, tier: 2, memory_limit_gb: 200, instance_limit: 50, past_due: false };
    private readonly failures: Array<{ route: string; answer: Answer }> = [];
    private seq = 0;

    /** The next request to this route (`METHOD /path-without-ids`) answers this. */
    failNext(route: string, answer: Answer) {
        this.failures.push({ route, answer });
    }

    /** An instance of another installation (or none). */
    addInstance(metadata: Record<string, string> | null, status = 'running', memory = 16, name?: string): string {
        const id = this.newId();
        this.instances.set(id, this.instance(id, { template: 'kodus-cell-x', resources: { cpu: 4, memory, disk: 100 }, metadata, status, ...(name ? { name } : {}) }));
        return id;
    }

    readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        this.calls.push({ method, url: url.toString(), path: url.pathname, headers, ...(body !== undefined ? { body } : {}) });

        // An instance URL (https://{id}.agent37.app/...): nothing listens there, agent37's edge answers.
        if (url.hostname.endsWith('.agent37.app') && url.hostname !== 'sandbox.agent37.app') {
            if (headers['x-agent37-key'] !== RECORDED_KEY) return json(401, { error: 'invalid_api_key' });
            const id = url.hostname.split('.')[0];
            return this.instances.has(id) ? json(502, { error: 'container_unreachable' }) : json(404, { error: 'not_found' });
        }
        const keyOk = url.hostname === 'sandbox.agent37.app' ? headers['x-agent37-key'] === RECORDED_KEY : headers.authorization === `Bearer ${RECORDED_KEY}`;
        if (!keyOk) return json(401, { error: { code: 'invalid_api_key', message: 'recorded' } });

        const route = `${method} ${url.pathname.replace(/\/v1\/instances\/[a-z0-9]+/, '/v1/instances/{id}').replace(/\/v1\/templates\/[^/]+/, '/v1/templates/{name}')}`;
        const fail = this.failures.findIndex((f) => f.route === route);
        if (fail >= 0) {
            const [{ answer }] = this.failures.splice(fail, 1);
            return json(answer.status, answer.body, answer.headers);
        }
        const m = /^\/v1\/instances\/([a-z0-9]+)(\/[a-z]+)?$/.exec(url.pathname);
        const id = m?.[1];
        const sub = m?.[2];
        const inst = id ? this.instances.get(id) : undefined;
        switch (true) {
            case route === 'GET /v1/billing':
                return json(200, this.billing);
            case route === 'GET /v1/instances':
                return json(200, { data: [...this.instances.values()].reverse().map((i) => this.read(i)) });
            case route === 'POST /v1/instances': {
                const nid = this.newId();
                const i = this.instance(nid, body);
                this.instances.set(nid, i);
                if (body.env) this.env.set(nid, { ...body.env });
                return json(201, this.read(i));
            }
            case !!id && !inst:
                return json(404, { error: { code: 'not_found', message: 'recorded' } });
            case !!id && method === 'GET' && !sub:
                return json(200, this.read(inst!));
            case !!id && method === 'PATCH' && !sub: {
                for (const k of ['idle_timeout_seconds', 'auto_sleep', 'auto_delete_seconds', 'network', 'metadata', 'name'] as const) if (body?.[k] !== undefined) (inst as any)[k] = body[k];
                if (body?.env) this.env.set(id!, { ...(this.env.get(id!) ?? {}), ...body.env });
                return json(200, this.read(inst!));
            }
            case !!id && method === 'DELETE' && !sub:
                this.instances.delete(id!);
                return json(200, { id, deleted: true });
            case method === 'POST' && sub === '/stop':
                inst!.status = 'stopped';
                return json(200, this.read(inst!));
            case method === 'POST' && sub === '/start':
                if (inst!.status !== 'stopped') return json(400, { error: { code: 'invalid_request', message: 'recorded' } });
                inst!.status = 'running';
                return json(200, this.read(inst!));
            case method === 'POST' && sub === '/exec':
                return json(200, { ...this.execAnswer, truncated: false });
            case method === 'POST' && sub === '/snapshot':
                this.templates.set(body.name, { name: body.name, status: 'saving' });
                return json(201, { name: body.name, scope: 'workspace', status: 'saving' });
            case route === 'GET /v1/templates/{name}': {
                const t = this.templates.get(decodeURIComponent(url.pathname.split('/').pop()!));
                return t ? json(200, t) : json(404, { error: { code: 'not_found', message: 'recorded' } });
            }
            case route === 'DELETE /v1/templates/{name}': {
                const name = decodeURIComponent(url.pathname.split('/').pop()!);
                if (!this.templates.delete(name)) return json(404, { error: { code: 'not_found', message: 'recorded' } });
                return json(200, { name, deleted: true });
            }
        }
        return json(404, { error: { code: 'not_found', message: 'recorded' } });
    };

    private instance(id: string, b: any): Instance {
        return {
            id,
            status: b.status ?? 'running',
            template: b.template,
            type: b.type ?? 'vm',
            region: b.region ?? 'us',
            resources: b.resources,
            name: b.name ?? null,
            metadata: b.metadata ?? null,
            network: b.network ?? 'allow-all',
            auto_sleep: b.auto_sleep ?? false,
            idle_timeout_seconds: b.idle_timeout_seconds ?? 900,
            auto_delete_seconds: b.auto_delete_seconds ?? null,
            past_due: false,
            url: `https://${id}.agent37.app`,
            created: 1_796_335_544 + this.seq,
        };
    }

    /** What a read returns: never `env`. */
    private read(i: Instance) {
        return { ...i };
    }

    private newId() {
        let n = ++this.seq * 7_919 + 1_000_003;
        let s = '';
        for (let k = 0; k < 10; k++) {
            s += ALPHABET[n % ALPHABET.length];
            n = Math.floor(n / ALPHABET.length) + k * 13;
        }
        return s;
    }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}
