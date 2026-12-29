import { type PlannedProbe, ReconAnswerSchema, RUN_PLAN_LIMITS } from '@libs/runtime/contracts/run-plan';

import { keepFirstStatuses, reconDoubts, reconOnBase, withoutHtmlAnsweredApiProbes } from './plan-recon';

// What a probe's first answer from base says about the probe itself: does
// the request reach the app, and can its compared fields show a change. Never
// what status to expect (planner-eval.md fix 2).

const planned = (path: string, over: Partial<PlannedProbe> = {}): PlannedProbe => ({
    entryPoint: `GET ${path}`,
    assertions: { kind: 'http', status: 200 },
    probe: { id: 'p', origin: 'agent', purpose: 'x', expected: 'x', compare: ['status', 'json'], spec: { kind: 'http', target: { service: 'app', port: 3000 }, method: 'GET', path, timeoutMs: 30_000 } },
    ...over,
});
const answer = (over: Record<string, unknown>) => ({ probeId: 'p', request: 'GET /x', ...over });

describe('reconDoubts', () => {
    it("an API path answered by the web app's HTML page is a doubt (demo-immich#1 without /api)", () => {
        expect(reconDoubts(planned('/server/ping'), answer({ status: 200, contentType: 'text/html', bodyStart: '<!doctype html>' }), [])).toEqual([expect.stringContaining('HTML page')]);
    });

    it('a 404 is a doubt, except on a route the PR adds (absent on base by design)', () => {
        expect(reconDoubts(planned('/x'), answer({ status: 404, contentType: 'text/plain' }), [])).toEqual([expect.stringContaining('404')]);
        expect(reconDoubts(planned('/x'), answer({ status: 404, contentType: 'text/plain' }), [{ id: 'GET /x', added: true }])).toEqual([]);
    });

    // Regression (mirror PR #4 backend runs): base answered 422 "Invalid parameters" to the planner's request, no doubt was raised, and the revision round kept a body the app rejects, so the plan ended with no probe.
    it('a 400 or 422 on a probe that expects success is a doubt: the body or the credential was not accepted, the handler never ran', () => {
        const post = planned('/order', { entryPoint: 'POST /order', assertions: { kind: 'http', status: 201 } });
        for (const status of [400, 422]) {
            const d = reconDoubts(post, answer({ status, contentType: 'application/json', bodyStart: '{"error":"Invalid parameters"}' }), []);
            expect(d).toEqual([expect.stringContaining(`${status}`)]);
            expect(d[0]).toMatch(/valid request|role/);
        }
    });

    // Regression (mirror PR #7): base answered 500 to a malformed POST /order, no doubt was raised, the replay compared two 500s and the gate called it pre-existing.
    it('a 5xx on a probe that expects success is a doubt that asks for the payload to be fixed', () => {
        const post = planned('/order', { entryPoint: 'POST /order', assertions: { kind: 'http', status: 201 } });
        const d = reconDoubts(post, answer({ status: 500, contentType: 'application/json', bodyStart: '{"error":"internal"}' }), []);
        expect(d).toEqual([expect.stringContaining('500')]);
        expect(d[0]).toContain('fix the payload');
    });

    it('a 422 is no doubt when the probe was planned to expect it', () => {
        const post = planned('/order', { entryPoint: 'POST /order', assertions: { kind: 'http', status: 422 } });
        expect(reconDoubts(post, answer({ status: 422, contentType: 'application/json', bodyStart: '{}' }), [])).toEqual([]);
    });

    // Regression: a recipe with many roles made a 401 doubt longer than the contract's 300, and the API refused the whole planner call (400).
    it('every doubt fits the contract the API validates, however many roles the recipe declares', () => {
        const a = answer({ status: 401, contentType: 'application/json', bodyStart: '{}' });
        const roles = Array.from({ length: 12 }, (_, i) => `store-operator-role-${i}`);
        const doubts = reconDoubts(planned('/orders'), a, [], roles);
        expect(doubts[0]).toContain('declares these roles: store-operator-role-0');
        for (const d of doubts) expect(d.length).toBeLessThanOrEqual(RUN_PLAN_LIMITS.reconDoubtChars);
        expect(ReconAnswerSchema.safeParse({ ...a, doubts }).success).toBe(true);
    });

    // Behavior: the planner is told which roles exist, or that none does, so its second round picks a role or another route.
    it('a 401 doubt names the roles the recipe declares, or says none exists', () => {
        const a = answer({ status: 401, contentType: 'application/json', bodyStart: '{}' });
        expect(reconDoubts(planned('/orders'), a, [], ['admin'])[0]).toContain('declares these roles: admin');
        expect(reconDoubts(planned('/orders'), a, [], [])[0]).toContain('declares no role');
    });

    // Behavior: a request refused before the handler reaches none of the changed code, so the planner gets a round to authenticate it.
    it('a 401 or 403 on base is a doubt that asks for the credential the app expects', () => {
        for (const status of [401, 403]) {
            expect(reconDoubts(planned('/orders'), answer({ status, contentType: 'application/json', bodyStart: '{}' }), [])).toEqual([expect.stringContaining('refused before the handler')]);
        }
        expect(reconDoubts(planned('/orders'), answer({ status: 200, contentType: 'application/json', bodyStart: '{}' }), [])).toEqual([]);
    });

    it('a body that varies between two requests, and a bodyIncludes base does not show, are doubts (demo-nextjs#2)', () => {
        const p = planned('/', { assertions: { kind: 'http', status: 200, bodyIncludes: 'Production configuration, ready to deploy' } });
        const doubts = reconDoubts(p, answer({ status: 200, contentType: 'text/plain', bodyStart: 'x', varies: true, bodyIncludesOnBase: false }), []);
        expect(doubts).toEqual([expect.stringContaining('different bodies'), expect.stringContaining('bodyIncludes')]);
    });

    it('a 2xx JSON answer that selects nothing on base is a doubt that asks for the data it selects (a filter over an empty store)', () => {
        const doubts = reconDoubts(planned('/orders/daily/mine'), { ...answer({ status: 200, contentType: 'application/json', bodyStart: '{"items":[],"total":0}' }), emptyOnBase: true }, []);
        expect(doubts).toEqual([expect.stringContaining('empty result')]);
        expect(doubts[0]).toContain('given');
        expect(doubts[0].length).toBeLessThanOrEqual(RUN_PLAN_LIMITS.reconDoubtChars);
    });

    it('an answer that only acknowledges the request is a doubt that asks for a probe that reads what it did', () => {
        const doubts = reconDoubts(planned('/orders'), { ...answer({ status: 204 }), acknowledgedOnBase: true }, []);
        expect(doubts).toEqual([expect.stringContaining('only acknowledged')]);
        expect(doubts[0]).toContain('"given"');
        expect(doubts[0].length).toBeLessThan(RUN_PLAN_LIMITS.reconDoubtChars);
    });

    it('a server error the plan predicted is still a doubt', () => {
        const doubts = reconDoubts(planned('/chat', { assertions: { kind: 'http', status: 503 } }), answer({ status: 503, contentType: 'application/json', bodyStart: '{"error":"x"}' }), []);
        expect(doubts).toEqual([expect.stringContaining('the 503 you expect')]);
    });

    it('a JSON 2xx answer on the path the plan names is no doubt', () => {
        expect(reconDoubts(planned('/api/x'), answer({ status: 200, contentType: 'application/json', bodyStart: '{}' }), [])).toEqual([]);
    });
});

describe('keepFirstStatuses', () => {
    it('a revised probe keeps the status first predicted for its id; a new probe keeps its own', () => {
        const first = [planned('/server/ping')];
        const revised = [planned('/api/server/ping', { assertions: { kind: 'http', status: 401 } }), { ...planned('/api/other'), probe: { ...planned('/api/other').probe, id: 'q' }, assertions: { kind: 'http' as const, status: 204 } }];
        expect(keepFirstStatuses(revised, first).map((p) => p.assertions?.status)).toEqual([200, 204]);
    });

    it('a probe that moved its write to given and reads the effect expects what the read answers', () => {
        const write = planned('/orders', { assertions: { kind: 'http', status: 204 } });
        write.probe = { ...write.probe, spec: { ...write.probe.spec, method: 'POST' } as never };
        const read = planned('/orders/1/cost', { given: [{ method: 'POST', path: '/orders' }] as never });
        expect(keepFirstStatuses([read], [write])[0].assertions?.status).toBe(200);
        expect(keepFirstStatuses([{ ...read, given: undefined }], [write])[0].assertions?.status).toBe(200);
    });

    // Seen on a planted bug: the 404 of the deleted product stayed on a read of the whole menu, failed on both sides and hid the bug.
    it('a probe that reads another route expects what that route answers; a corrected prefix or query is the same request', () => {
        const deleted = planned('/v1/products/p-1', { assertions: { kind: 'http', status: 404 } });
        const at = (path: string) => keepFirstStatuses([planned(path)], [deleted])[0].assertions?.status;
        expect(at('/v1/menu')).toBe(200);
        expect([at('/api/v1/products/p-1'), at('/v1/products/p-1/?x=1')]).toEqual([404, 404]);
    });
});

describe('reconOnBase', () => {
    const html = { 'content-type': 'text/html; charset=utf-8' };
    const recon = async (bodies: string[]) => {
        const left = [...bodies];
        const env = {
            probe: async (_claim: string, _probe: unknown, stepId: string) => ({ stepId, executor: 'observer' as const, imageId: 'img', transport: 'ok' as const, http: { status: 200, headers: html, body: left.shift() ?? '' } }),
        };
        const { answers } = await reconOnBase({ env: env as never, baseClaimId: 'c', probes: [planned('/')], entryPoints: [], stepIdOf: (i, n) => `s-${i}-${n}`, canaries: [] });
        return answers[0];
    };
    const page = (text: string, requestId: string) => `<!DOCTYPE html><html><body><p>${text}</p><script>self.__next_r="${requestId}"</script></body></html>`;

    it('an HTML page whose bytes differ per request only in an inline script does not vary: its text and markup are what the gate compares', async () => {
        expect((await recon([page('Orders', '109JB9rHd'), page('Orders', 'sX4lSiNKM')])).varies).toBe(false);
    });

    it('an HTML page whose text differs between two requests varies', async () => {
        const a = await recon([page('12:00:01', 'x'), page('12:00:02', 'x')]);
        expect(a.varies).toBe(true);
        expect(a.doubts).toEqual(expect.arrayContaining([expect.stringContaining('different text or markup')]));
    });
});

describe('reconOnBase on an answer that selects nothing', () => {
    const json = { 'content-type': 'application/json' };
    const recon = async (status: number, body: string, over: Partial<PlannedProbe> = {}) => {
        const env = { probe: async (_c: string, _p: unknown, stepId: string) => ({ stepId, executor: 'observer' as const, imageId: 'img', transport: 'ok' as const, http: { status, headers: json, body } }) };
        const { answers } = await reconOnBase({ env: env as never, baseClaimId: 'c', probes: [{ ...planned('/orders'), ...over }], entryPoints: [], stepIdOf: (i, n) => `s-${i}-${n}`, canaries: [] });
        return answers[0];
    };

    it('an empty list, or an envelope of empty lists and zero counts, is a doubt; the answer still fits the contract', async () => {
        for (const body of ['[]', '{"orders":[],"summary":{"count":0,"total":0}}']) {
            const a = await recon(200, body);
            expect(a.doubts).toEqual([expect.stringContaining('empty result')]);
            expect(ReconAnswerSchema.safeParse(a).success).toBe(true);
        }
    });

    // Behavior (2026-12-28): a tool answered "video not found" in a 200 to three probes, and the plan was accepted as it was.
    it('a refusal in the body of a 200 is a doubt, unless the probe names its text; the answer still fits the contract', async () => {
        const body = '{"jsonrpc":"2.0","id":1,"result":{"content":[],"structuredContent":{"rendered":"video not found","status":"failed"}}}';
        const a = await recon(200, body);
        expect(a.doubts).toEqual([
            'base answered 200, but its body says the request was refused, so the changed code may not have run: read why and the code behind it, make what it asks for with given, or cannotProve; if the refusal is what you test, name its text in assertions.bodyIncludes',
        ]);
        expect(ReconAnswerSchema.safeParse(a).success).toBe(true);
        expect((await recon(200, body, { assertions: { kind: 'http', status: 200, bodyIncludes: 'video not found' } })).doubts).toEqual([]);
    });

    it('an answer with an item, a 204 with no body, a count with a name, or an error is not an empty result', async () => {
        for (const [status, body] of [[200, '[{"id":1}]'], [204, ''], [200, '{"name":"x","count":0}'], [404, '[]']] as const) {
            expect((await recon(status, body)).doubts.filter((d) => d.includes('empty result'))).toEqual([]);
        }
    });
});

describe('reconOnBase with given requests', () => {
    const json = { 'content-type': 'application/json' };
    const withGiven = (): PlannedProbe => {
        const p = planned('/api/stock-checks', { entryPoint: 'POST /api/stock-checks' });
        if (p.probe.spec.kind !== 'http') throw new Error('http');
        return {
            ...p,
            probe: { ...p.probe, spec: { ...p.probe.spec, method: 'POST', path: '/api/stock-checks/{{product_id}}' } },
            given: [{ method: 'POST', path: '/api/products', headers: { 'Content-Type': 'application/json' }, body: '{"name":"Mug"}', capture: { product_id: '$.id' } }],
        };
    };
    const recon = async (answers: Array<{ status: number; body: string }>) => {
        const sent: string[] = [];
        const ids: string[] = [];
        const left = [...answers];
        const env = {
            probe: async (_claim: string, probe: { spec: { method: string; path: string } }, stepId: string) => {
                sent.push(`${probe.spec.method} ${probe.spec.path}`);
                ids.push(stepId);
                const a = left.shift() ?? { status: 500, body: '' };
                return { stepId, executor: 'observer' as const, imageId: 'img', transport: 'ok' as const, http: { status: a.status, headers: json, body: a.body } };
            },
        };
        const { answers: out } = await reconOnBase({ env: env as never, baseClaimId: 'c', probes: [withGiven()], entryPoints: [], stepIdOf: (i, n) => `s-${i}-${n}`, canaries: [], sleep: async () => undefined });
        return { sent, ids, answer: out[0] };
    };

    // Behavior: every send, the given requests' too, takes its step id from the caller's derivation (a uuid on a real hub).
    it('derives the given requests\' step ids from the caller, distinct from the probe\'s', async () => {
        const { ids } = await recon([
            { status: 201, body: '{"id":"7"}' },
            { status: 200, body: '{"items":[]}' },
        ]);
        expect(ids).toEqual(['s-0-100', 's-0-0']);
    });

    it('plays the given requests first and sends the probe with the captured value written in', async () => {
        const { sent, answer } = await recon([
            { status: 201, body: '{"id":"7"}' },
            { status: 200, body: '{"items":[]}' },
        ]);
        expect(sent).toEqual(['POST /api/products', 'POST /api/stock-checks/7']);
        expect(answer).toMatchObject({ status: 200 });
    });

    it.each([400, 409, 422, 500])('says base is not reset when a given request was refused as a record already there may be (%s)', async (status) => {
        expect((await recon([{ status, body: '' }, { status, body: '' }, { status, body: '' }])).answer.doubts[0]).toContain('base is not reset');
    });
    it.each([[401, ''], [403, ''], [404, ''], [405, ''], [201, '{"uuid":1}']])('does not blame the values for another failure (%s)', async (status, body) => {
        const [doubt] = (await recon([{ status, body }])).answer.doubts;
        expect(doubt).toContain('given request 1');
        expect(doubt).not.toContain('values of its own');
    });

    it('reports failed given requests as the probe\'s doubt and does not send the probe', async () => {
        const { sent, answer } = await recon([{ status: 422, body: '{}' }]);
        expect(sent).toEqual(['POST /api/products']);
        expect(answer.doubts).toEqual([expect.stringContaining('the given requests failed on base: given request 1 (POST /api/products) answered 422')]);
    });
});

describe('withoutHtmlAnsweredApiProbes', () => {
    const html = (request: string) => ({ probeId: 'p', request, status: 200, contentType: 'text/html; charset=utf-8', doubts: ['base answered an HTML page'] });
    const http = (method: 'GET' | 'POST', path: string, over: Record<string, unknown> = {}): PlannedProbe =>
        planned(path, { entryPoint: `${method} ${path}`, probe: { ...planned(path).probe, spec: { kind: 'http', target: { service: 'app', port: 8080 }, method, path, timeoutMs: 30_000, ...over } } });

    it('moves an API request base answered with HTML, kept unchanged, to cannotProve', () => {
        const r = withoutHtmlAnsweredApiProbes([http('POST', '/v1/order', { body: '{}' })], [html('POST /v1/order')]);
        expect(r.probes).toEqual([]);
        expect(r.cannotProve).toEqual([expect.stringContaining('POST /v1/order: POST /v1/order answered an HTML page')]);
    });

    it('a GET with a JSON accept header is API-shaped too', () => {
        expect(withoutHtmlAnsweredApiProbes([http('GET', '/v1/order', { headers: { Accept: 'application/json' } })], [html('GET /v1/order')]).probes).toEqual([]);
    });

    it('keeps a probe the revision moved, a plain GET of a page, and a probe whose answer was not HTML', () => {
        expect(withoutHtmlAnsweredApiProbes([http('POST', '/api/v1/order', { body: '{}' })], [html('POST /v1/order')]).probes).toHaveLength(1);
        expect(withoutHtmlAnsweredApiProbes([http('GET', '/orders')], [html('GET /orders')]).probes).toHaveLength(1);
        expect(withoutHtmlAnsweredApiProbes([http('POST', '/v1/order', { body: '{}' })], [{ ...html('POST /v1/order'), contentType: 'application/json' }]).probes).toHaveLength(1);
    });
});

describe('a masked value the machine did not keep', () => {
    it('is told as it is: other values in the requests would change nothing', async () => {
        const probe = planned('/orders');
        const item = { ...probe, given: [{ method: 'POST', path: '/login', capture: { token: '$.token' } }], probe: { ...probe.probe, spec: { ...probe.probe.spec, headers: { Authorization: 'Bearer {{token}}' } } } };
        const env = { probe: async (_c: string, _p: unknown, stepId: string) => ({ stepId, executor: 'observer' as const, imageId: 'img', transport: 'ok' as const, http: { status: 200, body: JSON.stringify({ token: '[redacted:jwt]' }) } }) };
        const { answers } = await reconOnBase({ env: env as never, baseClaimId: 'c', probes: [item as never], entryPoints: [], stepIdOf: (i, n) => `s-${i}-${n}`, canaries: [] });
        expect(answers[0].doubts[0]).toContain('a limit of the machine');
        expect(answers[0].doubts[0]).not.toContain('base is not reset');
    });
});
