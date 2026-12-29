import { devSealKey } from '../../testing/dev-seal-key';
import { SealedSecretOpener } from '../secrets/sealed-tokens';
import { HttpLlmGateway, type FetchLike } from './http-llm-gateway';
import { LlmBudgetExceededError, LlmRequest, LlmUnavailableError } from './llm-gateway';

const TOKEN = 'krt1.fake-run-token.sig';
const secrets = new SealedSecretOpener(devSealKey());
// The Run token arrives sealed for its Run; the gateway opens it for the call only.
const req: LlmRequest = { runId: 'run-1', organizationId: 'org-1', runToken: secrets.seal(TOKEN, 'run-1'), task: 'runtime.plan', messages: [{ role: 'user', content: 'explore' }] };

const fakeFetch = (status: number, body: unknown) => {
    const calls: any[] = [];
    const fn: FetchLike = async (url, init) => {
        calls.push({ url, init });
        return { status, ok: status >= 200 && status < 300, json: async () => body };
    };
    return { fn, calls };
};

describe('HttpLlmGateway', () => {
    it('posts the turn with the Run token and maps text + usage', async () => {
        const f = fakeFetch(200, { text: 'plan', usage: { inputTokens: 10, outputTokens: 5 }, budget: { remaining: 85 } });
        const metrics = { recordLlmBudget: jest.fn(), recordLlmTokens: jest.fn() } as any;
        const res = await new HttpLlmGateway('http://api.test/', { secrets, fetch: f.fn, metrics, maxOutputTokens: 900 }).complete({ ...req, task: 'runtime.intent' });

        expect(res).toEqual({ text: 'plan', usage: { inputTokens: 10, outputTokens: 5 } });
        expect(f.calls[0].url).toBe('http://api.test/internal/runtime/llm');
        expect(f.calls[0].init.headers.authorization).toBe(`Bearer ${TOKEN}`);
        expect(JSON.parse(f.calls[0].init.body)).toEqual({ runId: 'run-1', task: 'runtime.intent', messages: req.messages, maxOutputTokens: 900 });
        expect(metrics.recordLlmBudget.mock.calls[0][0]).toBeCloseTo(0.15);
        expect(metrics.recordLlmBudget.mock.calls[0][1]).toEqual({ orgId: 'org-1', state: 'ok' });
        // The tokens of the answer, by the task the worker asked for (runtime.llm.tokens).
        expect(metrics.recordLlmTokens).toHaveBeenCalledWith({ inputTokens: 10, outputTokens: 5 }, { orgId: 'org-1', task: 'runtime.intent' });
    });

    it("a turn's own output budget wins over the gateway's default", async () => {
        const f = fakeFetch(200, { text: '{}', usage: { inputTokens: 1, outputTokens: 1 } });
        await new HttpLlmGateway('http://api.test/', { secrets, fetch: f.fn, maxOutputTokens: 900 }).complete({ ...req, task: 'runtime.intent_author', maxOutputTokens: 16_000 });
        expect(JSON.parse(f.calls[0].init.body).maxOutputTokens).toBe(16_000);
    });

    it("a turn's abort signal reaches the request: a stop ends a send under way", async () => {
        const controller = new AbortController();
        const f = fakeFetch(200, { text: '{}', usage: { inputTokens: 1, outputTokens: 1 } });
        await new HttpLlmGateway('http://api.test/', { secrets, fetch: f.fn }).complete({ ...req, task: 'runtime.intent_author', signal: controller.signal, deadline: Date.now() + 60_000 });
        const sent: AbortSignal = f.calls[0].init.signal;
        expect(sent.aborted).toBe(false);
        controller.abort();
        expect(sent.aborted).toBe(true);
    });

    it('maps 429 llm_budget_exceeded to LlmBudgetExceededError', async () => {
        const f = fakeFetch(429, { code: 'llm_budget_exceeded', scope: 'run' });
        await expect(new HttpLlmGateway('http://api.test', { secrets, fetch: f.fn }).complete(req)).rejects.toBeInstanceOf(LlmBudgetExceededError);
    });

    it('reads the scope, spent and limit of a budget refusal as the exceptions filter shapes it, so the Run ends with the budget as its reason', async () => {
        const f = fakeFetch(429, { statusCode: 429, message: 'LLM budget spent', code: 'llm_budget_exceeded', details: { scope: 'org_day', spent: 9, limit: 8 } });
        const err = await new HttpLlmGateway('http://api.test', { secrets, fetch: f.fn }).complete(req).catch((e) => e);
        expect(err).toBeInstanceOf(LlmBudgetExceededError);
        expect(err).toMatchObject({ scope: 'org_day', spent: 9, limit: 8 });
        expect(err.reason).toBe('the LLM budget of this organization for the day is spent (scope org_day: 9 of 8 tokens); it resets at 00:00 UTC');
    });

    it.each([400, 401, 403, 429, 502, 503])('maps %s to LlmUnavailableError without the token', async (status) => {
        const f = fakeFetch(status, { message: 'nope' });
        const err = await new HttpLlmGateway('http://api.test', { secrets, fetch: f.fn }).complete(req).catch((e) => e);
        expect(err).toBeInstanceOf(LlmUnavailableError);
        expect(err.message).toContain(String(status));
        expect(err.message).not.toContain(TOKEN);
    });

    it('names a 403 the product did not write as a refusal in front of the API, and keeps the product\'s own wording', async () => {
        const waf = fakeFetch(403, undefined);
        await expect(new HttpLlmGateway('http://api.test', { secrets, fetch: waf.fn }).complete(req)).rejects.toThrow("the LLM gateway was refused before it reached the product (HTTP 403 with no answer of the product's: a load balancer, proxy or firewall in front of the API refused the request)");
        const product = fakeFetch(500, { statusCode: 500, message: 'Internal server error' });
        await expect(new HttpLlmGateway('http://api.test', { secrets, fetch: product.fn }).complete(req)).rejects.toThrow(/^the LLM gateway answered 500$/);
    });

    it('maps a network failure to LlmUnavailableError without the token', async () => {
        const fn: FetchLike = async () => {
            throw new TypeError(`fetch failed for ${TOKEN}`);
        };
        const err = await new HttpLlmGateway('http://api.test', { secrets, fetch: fn }).complete(req).catch((e) => e);
        expect(err).toBeInstanceOf(LlmUnavailableError);
        expect(err.message).not.toContain(TOKEN);
    });

    it('refuses a turn without a Run token before calling out', async () => {
        const f = fakeFetch(200, {});
        await expect(new HttpLlmGateway('http://api.test', { secrets, fetch: f.fn }).complete({ ...req, runToken: '' })).rejects.toBeInstanceOf(LlmUnavailableError);
        expect(f.calls).toHaveLength(0);
    });
    it('refuses a token sealed for another Run, or not sealed, without calling out', async () => {
        const f = fakeFetch(200, { text: 'plan', usage: { inputTokens: 1, outputTokens: 1 } });
        const gw = new HttpLlmGateway('http://api.test', { secrets, fetch: f.fn });
        await expect(gw.complete({ ...req, runToken: secrets.seal(TOKEN, 'run-2') })).rejects.toBeInstanceOf(LlmUnavailableError);
        await expect(gw.complete({ ...req, runToken: TOKEN })).rejects.toBeInstanceOf(LlmUnavailableError);
        expect(f.calls).toHaveLength(0);
    });

    it('unwraps the API envelope ({ statusCode, type, data }) of a success', async () => {
        const f = fakeFetch(200, { statusCode: 200, type: 'Object', data: { text: 'plan', usage: { inputTokens: 3, outputTokens: 2 } } });
        const res = await new HttpLlmGateway("http://api.test", { secrets, fetch: f.fn }).complete(req);
        expect(res).toEqual({ text: 'plan', usage: { inputTokens: 3, outputTokens: 2 } });
    });

    it('sends again a turn the product never received (it was restarting), never one that may have reached it', async () => {
        const net = (code: string) => new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
        let calls = 0;
        const restarting: FetchLike = async (...a) => {
            if (++calls < 3) throw net('ECONNREFUSED');
            return fakeFetch(200, { text: 'plan', usage: { inputTokens: 1, outputTokens: 1 } }).fn(...a);
        };
        const slept: number[] = [];
        const sleep = async (ms: number) => void slept.push(ms);
        await expect(new HttpLlmGateway('http://api.test', { secrets, fetch: restarting, sleep, connectRetryDelaysMs: [1, 2, 3] }).complete(req)).resolves.toMatchObject({ text: 'plan' });
        expect(slept).toEqual([1, 2]);

        // The product may have run (and billed) the turn: it is not deduplicated, so it is not sent again.
        let sent = 0;
        const reset: FetchLike = async () => {
            sent++;
            throw net('ECONNRESET');
        };
        const err = await new HttpLlmGateway('http://api.test', { secrets, fetch: reset, sleep, connectRetryDelaysMs: [1, 2, 3] }).complete(req).catch((e) => e);
        expect(err).toBeInstanceOf(LlmUnavailableError);
        expect(err.message).toBe('LLM gateway unreachable (TypeError: ECONNRESET)');
        expect(sent).toBe(1);
    });
});
