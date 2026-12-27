import { devSealKey } from '../../testing/dev-seal-key';
import { SealedSecretOpener } from '../secrets/sealed-tokens';
import type { FetchLike } from './http-llm-gateway';
import { HttpRunPlanClient, RunPlanRequestRefusedError } from './http-run-plan';
import { LlmBudgetExceededError, LlmProviderQuotaError, LlmUnavailableError } from './llm-gateway';

const TOKEN = 'krt1.fake-run-token.sig';
const secrets = new SealedSecretOpener(devSealKey());
const call = { runId: 'run-1', organizationId: 'org-1', runToken: secrets.seal(TOKEN, 'run-1'), body: { round: 1 } as any };
const PLANNED = { status: 'no_plan', reason: 'nothing changed that runs', rejected: [], usage: { inputTokens: 1, outputTokens: 1 }, steps: 1 };
const net = (code: string) => new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });

describe('HttpRunPlanClient', () => {
    it('sends again a planner round the product never received (it was restarting), never one that may have reached it', async () => {
        const slept: number[] = [];
        const sleep = async (ms: number) => void slept.push(ms);
        let calls = 0;
        const restarting: FetchLike = async () => {
            if (++calls < 3) throw net('ECONNREFUSED');
            return { status: 200, ok: true, json: async () => ({ statusCode: 200, type: 'Object', data: PLANNED }) };
        };
        await expect(new HttpRunPlanClient('http://api.test', { secrets, fetch: restarting, sleep, connectRetryDelaysMs: [1, 2, 3] }).plan(call)).resolves.toMatchObject({ status: 'no_plan' });
        expect(slept).toEqual([1, 2]);

        // The round may have reached the product, which does not deduplicate it: even with the whole window left, it ends with the same error.
        let sent = 0;
        const timedOut: FetchLike = async () => {
            sent++;
            throw net('UND_ERR_HEADERS_TIMEOUT');
        };
        const err = await new HttpRunPlanClient('http://api.test', { secrets, fetch: timedOut, sleep, connectRetryDelaysMs: [1, 2, 3] }).plan(call).catch((e) => e);
        expect(err).toBeInstanceOf(LlmUnavailableError);
        expect(err.message).toBe('the test planner did not answer (TypeError: UND_ERR_HEADERS_TIMEOUT)');
        expect(sent).toBe(1);
    });

    describe('a round refused as overloaded', () => {
        const ok = { status: 200, ok: true, json: async () => ({ statusCode: 200, type: 'Object', data: PLANNED }) };
        const OVERLOADED = { statusCode: 503, code: 'llm_overloaded', message: 'The model provider is overloaded; try again shortly' };
        const refused = (status: number, retryAfter?: string, body: unknown = status === 503 ? OVERLOADED : {}) => ({ status, ok: false, headers: { get: (n: string) => (n.toLowerCase() === 'retry-after' ? (retryAfter ?? null) : null) }, json: async () => body });
        // A fake clock the pauses advance; random 0.5 makes the jitter factor exactly 1.
        const clock = { t: 1_000_000 };
        const client = (fetch: FetchLike, slept: number[], log: object[] = [], extra: object = {}) =>
            new HttpRunPlanClient('http://api.test', { secrets, fetch, sleep: async (ms) => void (slept.push(ms), (clock.t += ms)), now: () => clock.t, random: () => 0.5, transientBaseMs: 1_000, log: { warn: (o: object) => void log.push(o) }, ...extra });
        beforeEach(() => void (clock.t = 1_000_000));

        it('is sent again after a backoff that honours Retry-After (capped), then planned', async () => {
            for (const status of [429, 503]) {
                const slept: number[] = [];
                const log: any[] = [];
                let calls = 0;
                const f: FetchLike = async () => (++calls === 1 ? refused(status, '7') : calls === 2 ? refused(status, '60') : ok);
                await expect(client(f, slept, log).plan(call)).resolves.toMatchObject({ status: 'no_plan' });
                expect(calls).toBe(3);
                expect(slept).toEqual([7_000, 45_000]);
                expect(log.map((l) => [l.msg, l.status, l.waitMs])).toEqual([['run.plan.retried', status, 7_000], ['run.plan.retried', status, 45_000]]);
            }
        });

        it('retries a 503 with a capped exponential backoff until it succeeds, within the window', async () => {
            const slept: number[] = [];
            const log: any[] = [];
            let calls = 0;
            const f: FetchLike = async () => (++calls <= 8 ? refused(503) : ok);
            await expect(client(f, slept, log).plan(call)).resolves.toMatchObject({ status: 'no_plan' });
            expect(slept).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 45_000, 45_000]);
            expect(log.map((l) => l.elapsedMs)).toEqual([0, 1_000, 3_000, 7_000, 15_000, 31_000, 63_000, 108_000]);
        });

        it('gives up after the window with the reason it ends with today', async () => {
            const slept: number[] = [];
            let calls = 0;
            const f: FetchLike = async () => (calls++, refused(503));
            const err = await client(f, slept).plan(call).catch((e) => e);
            expect(err).toBeInstanceOf(LlmUnavailableError);
            expect(err.message).toBe('the test planner answered 503');
            expect(slept.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(300_000);
            expect(slept.reduce((a, b) => a + b, 0)).toBeGreaterThan(255_000);
            expect(calls).toBe(slept.length + 1);
        });

        // The product's 502 llm_unavailable is thrown AFTER the model ran, and the product does not deduplicate rounds.
        it('sends a round once when the product answers 502 llm_unavailable, whether the model failed or the planner timed out', async () => {
            const slept: number[] = [];
            let calls = 0;
            const f: FetchLike = async () => (calls++, refused(502, undefined, { statusCode: 502, code: 'llm_unavailable', message: "Kody's model call failed" }));
            const err = await client(f, slept).plan(call).catch((e) => e);
            expect(err).toBeInstanceOf(LlmUnavailableError);
            expect(err.message).toBe('the test planner answered 502');
            expect(calls).toBe(1);
            expect(slept).toEqual([]);
        });

        it('sends a round once when a gateway answers 502, 504 or 408 without the product\'s body, since the round may have reached it', async () => {
            for (const status of [502, 504, 408]) {
                let calls = 0;
                const f: FetchLike = async () => (calls++, refused(status));
                await expect(client(f, []).plan(call)).rejects.toThrow(`a gateway in front of the test planner answered ${status}, with no answer of the product's`);
                expect(calls).toBe(1);
            }
        });

        it('sends again after a bare 429 (a throttle in front of the planner: the round did not run), and after a refused connection once the connect pauses are spent', async () => {
            for (const failure of [429, net('ECONNREFUSED'), net('ENOTFOUND')]) {
                let calls = 0;
                const f: FetchLike = async () => {
                    if (++calls > 1) return ok;
                    if (typeof failure === 'number') return refused(failure);
                    throw failure;
                };
                await expect(client(f, [], [], { connectRetryDelaysMs: [] }).plan(call)).resolves.toMatchObject({ status: 'no_plan' });
                expect(calls).toBe(2);
            }
        });

        it('never sends again a round after a reset or a timeout, which may have reached the product', async () => {
            for (const failure of [net('ECONNRESET'), net('UND_ERR_SOCKET'), Object.assign(new Error('t'), { name: 'TimeoutError' })]) {
                let calls = 0;
                const f: FetchLike = async () => (calls++, Promise.reject(failure));
                await expect(client(f, []).plan(call)).rejects.toBeInstanceOf(LlmUnavailableError);
                expect(calls).toBe(1);
            }
        });

        // QA, 2026-12: a web application firewall in front of the API answered 403 with its own HTML page; the Run said
        // "llm unavailable" and no log named the refusal, so it read as a model outage.
        it('names a 4xx nobody in the product wrote as a refusal in front of the API, logs it, and never sends the round again', async () => {
            const log: any[] = [];
            let calls = 0;
            const firewall: FetchLike = async () => (calls++, { status: 403, ok: false, headers: { get: () => null }, json: async () => { throw new SyntaxError('Unexpected token <'); } });
            const err = await client(firewall, [], log).plan(call).catch((e) => e);
            expect(err).toBeInstanceOf(LlmUnavailableError);
            expect(err.message).toBe("the test planner was refused before it reached the product (HTTP 403 with no answer of the product's: a load balancer, proxy or firewall in front of the API refused the request)");
            expect(calls).toBe(1);
            expect(log).toEqual([expect.objectContaining({ msg: 'run.plan.refused', runId: 'run-1', round: 1, status: 403, productAnswer: false })]);

            // The product's own 403 keeps its plain wording.
            const product: FetchLike = async () => refused(403, undefined, { statusCode: 403, message: 'Forbidden' });
            await expect(client(product, []).plan(call)).rejects.toThrow(/^the test planner answered 403$/);
        });

        it('stops short of the Run deadline, keeping the reserve for the tests', async () => {
            const slept: number[] = [];
            const f: FetchLike = async () => refused(503);
            const deadline = clock.t + 5 * 60_000 + 20_000;
            const err = await client(f, slept).plan({ ...call, deadline }).catch((e) => e);
            expect(err.message).toBe('the test planner answered 503');
            expect(slept).toEqual([1_000, 2_000, 4_000, 8_000]);
        });

        it('names the budget that refused, as the filter shapes it (code and details under a message)', async () => {
            const f: FetchLike = async () => refused(429, undefined, { statusCode: 429, message: 'LLM budget spent', code: 'llm_budget_exceeded', details: { scope: 'pull_request', spent: 612_000, limit: 600_000 } });
            const err = await client(f, []).plan(call).catch((e) => e);
            expect(err).toBeInstanceOf(LlmBudgetExceededError);
            expect(err.scope).toBe('pull_request');
            expect(err.spent).toBe(612_000);
            expect(err.limit).toBe(600_000);
            expect(err.message).toBe('the LLM budget of this pull request is spent (scope pull_request: 612000 of 600000 tokens)');
            expect(err.reason).toBe('the LLM budget of this pull request is spent (scope pull_request: 612000 of 600000 tokens); it does not reset by itself: raise the limit to test this pull request again');
        });

        it('says when each scope resets', async () => {
            const reason = async (scope: string) => {
                const f: FetchLike = async () => refused(429, undefined, { code: 'llm_budget_exceeded', message: 'x', details: { scope, spent: 5, limit: 4 } });
                return (await client(f, []).plan(call).catch((e) => e)).reason;
            };
            expect(await reason('org_day')).toBe("the LLM budget of this organization for the day is spent (scope org_day: 5 of 4 tokens); it resets at 00:00 UTC");
            expect(await reason('run')).toBe('the LLM budget of this Run is spent (scope run: 5 of 4 tokens); a new Run starts with a fresh budget');
            expect(await reason('fork_day')).toBe("the LLM budget of this organization's fork pull requests for the day is spent (scope fork_day: 5 of 4 tokens); it resets at 00:00 UTC");
        });

        it('still reads a body that carries the scope at the top level', async () => {
            const f: FetchLike = async () => refused(429, undefined, { code: 'llm_budget_exceeded', scope: 'run', spent: 1, limit: 2 });
            const err = await client(f, []).plan(call).catch((e) => e);
            expect([err.scope, err.spent, err.limit]).toEqual(['run', 1, 2]);
        });

        it('never retries a budget refusal, however much of the window is left', async () => {
            let calls = 0;
            const f: FetchLike = async () => (calls++, refused(429, '1', { code: 'llm_budget_exceeded', scope: 'run' }));
            await expect(client(f, []).plan(call)).rejects.toBeInstanceOf(LlmBudgetExceededError);
            expect(calls).toBe(1);
        });

        it('never retries a spent provider quota, and carries when it returns', async () => {
            let calls = 0;
            const f: FetchLike = async () => (calls++, refused(429, '1', { statusCode: 429, code: 'llm_quota_exhausted', message: 'x', resetsAt: '2026-12-03T14:30:45.000Z' }));
            const err = await client(f, []).plan(call).catch((e) => e);
            expect(err).toBeInstanceOf(LlmProviderQuotaError);
            expect(err).not.toBeInstanceOf(LlmBudgetExceededError);
            expect(err.resetsAt).toBe('2026-12-03T14:30:45.000Z');
            expect(calls).toBe(1);
        });

        it('ignores a reset time that is not a time', async () => {
            const f: FetchLike = async () => refused(429, undefined, { code: 'llm_quota_exhausted', resetsAt: 'soon' });
            expect((await client(f, []).plan(call).catch((e) => e)).resetsAt).toBeUndefined();
        });

        it('never sends again a 4xx other than 429, nor the budget refusal', async () => {
            for (const [status, body] of [[400, {}], [401, {}], [404, {}], [429, { code: 'llm_budget_exceeded', scope: 'run' }]] as const) {
                const slept: number[] = [];
                let calls = 0;
                const f: FetchLike = async () => (calls++, refused(status, '1', body));
                await expect(client(f, slept).plan(call)).rejects.toThrow();
                expect(calls).toBe(1);
                expect(slept).toEqual([]);
            }
        });

        // Regression: a recon doubt over the contract's limit made the API answer 400, and the Run ended "LLM unavailable".
        it('names a 400 as the product refusing the request, with its validation message, not as an LLM outage', async () => {
            const f: FetchLike = async () => refused(400, undefined, { statusCode: 400, message: 'recon.answers.0.doubts.0: Too big: expected string to have <=300 characters' });
            const e = await client(f, []).plan(call).catch((x) => x);
            expect(e).toBeInstanceOf(RunPlanRequestRefusedError);
            expect(e).not.toBeInstanceOf(LlmUnavailableError);
            expect(e.message).toContain('refused the request as invalid (400): recon.answers.0.doubts.0: Too big');
        });

        it('keeps the total wait within the window even when Retry-After asks for more', async () => {
            const slept: number[] = [];
            const f: FetchLike = async () => refused(429, '60');
            await client(f, slept).plan(call).catch(() => undefined);
            expect(slept).toEqual([45_000, 45_000, 45_000, 45_000, 45_000, 45_000]);
        });

        it('never waits less than the backoff of that try, so a Retry-After of 1 ms cannot hot-loop', async () => {
            const slept: number[] = [];
            let calls = 0;
            const f: FetchLike = async () => (++calls <= 2 ? refused(429, '0.001') : ok);
            await client(f, slept).plan(call);
            expect(slept).toEqual([1_000, 2_000]);
        });

        it('stops at once when Retry-After asks for more than the window or the Run time has left, instead of polling', async () => {
            const slept: number[] = [];
            let calls = 0;
            const f: FetchLike = async () => (calls++, refused(429, '3600'));
            await expect(client(f, slept).plan(call)).rejects.toThrow('the test planner was refused before it reached the product (HTTP 429');
            expect(calls).toBe(1);
            expect(slept).toEqual([]);

            let again = 0;
            const g: FetchLike = async () => (again++, refused(429, '40'));
            const deadline = clock.t + 5 * 60_000 + 30_000;
            await expect(client(g, slept).plan({ ...call, deadline })).rejects.toThrow('(HTTP 429');
            expect(again).toBe(1);
        });

        it('never waits 0 ms: a Retry-After that is negative, zero, a past date or unreadable uses the backoff of that try', async () => {
            for (const retryAfter of ['-5', '0', 'Wed, 21 Oct 2015 07:28:00 GMT', 'soon']) {
                const slept: number[] = [];
                let calls = 0;
                const f: FetchLike = async () => (++calls <= 2 ? refused(429, retryAfter) : ok);
                await client(f, slept).plan(call);
                expect(slept).toEqual([1_000, 2_000]);
            }
        });

        it('stops, as a cancelled call does, when the Run is cancelled during the pause: no further round is sent', async () => {
            const ctl = new AbortController();
            let calls = 0;
            const f: FetchLike = async () => (calls++, refused(429, '30'));
            // a sleep that only ends when the signal aborts
            const c = new HttpRunPlanClient('http://api.test', { secrets, fetch: f, sleep: (_ms, signal) => new Promise((_r, rej) => signal?.addEventListener('abort', () => rej(signal.reason))) });
            const p = c.plan({ ...call, signal: ctl.signal }).catch((e) => e);
            await new Promise((r) => setTimeout(r, 10));
            ctl.abort(new Error('cancelled'));
            expect(await p).toMatchObject({ message: 'cancelled' });
            expect(calls).toBe(1);
        });

        it('does not send the next round when the signal aborts as the pause ends', async () => {
            const ctl = new AbortController();
            let calls = 0;
            const f: FetchLike = async () => (calls++, refused(429, '1'));
            const c = new HttpRunPlanClient('http://api.test', { secrets, fetch: f, sleep: async () => ctl.abort(new Error('cancelled')) });
            await expect(c.plan({ ...call, signal: ctl.signal })).rejects.toThrow('cancelled');
            expect(calls).toBe(1);
        });
    });
});
