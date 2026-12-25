import { CanaryLeakError } from '../canary/canary';
import { loginPlaceholder, type SessionOpenResult } from '@libs/runtime/contracts/login-session';
import type { ModelTurnRequest, ModelTurnResponse } from '@libs/runtime/contracts/model-turn';

import type { LoginScripts } from '../run/pg-login-scripts';
import type { WorkerModelTurnClient } from './http-model-turn';
import { learnLogin } from './login-learner';
import { workerLoginLoop } from './login-model-loop';

const RUN = '11111111-1111-4111-8111-111111111111';
const script = {
    steps: [
        { goto: '/login' },
        { fill: ['#email', loginPlaceholder('admin', 'email')] },
        { fill: ['#password', loginPlaceholder('admin', 'password')] },
        { click: 'button[type=submit]' },
    ],
    signedIn: '[data-testid=avatar]',
};
const explore = { steps: [{ goto: '/login' }], viewport: { width: 1280, height: 800 }, timeoutMs: 20_000 };

/** A product gateway that answers each turn with the next scripted tool call (or text), through the real frame checks. */
function gateway(turns: Array<{ tool: 'explore' | 'save_login'; input: unknown } | { text: string }>) {
    const requests: ModelTurnRequest[] = [];
    const client: WorkerModelTurnClient = {
        complete: async ({ request }) => {
            requests.push(request);
            const turn = turns.shift() ?? { text: 'done' };
            const content =
                'tool' in turn
                    ? [{ type: 'tool-call' as const, toolCallId: `call-${requests.length}`, toolName: turn.tool, input: JSON.stringify(turn.input) }]
                    : [{ type: 'text' as const, text: turn.text }];
            return {
                v: 1,
                scope: request.scope,
                generation: { content, finishReason: { unified: 'tool' in turn ? 'tool-calls' : 'stop', raw: 'x' }, usage: { reported: false }, warnings: [] },
                budget: { remainingTokens: 10_000, usageBasis: 'reservation' },
            } as unknown as ModelTurnResponse;
        },
    };
    return { client, requests };
}

const loopOf = (client: WorkerModelTurnClient) => workerLoginLoop({ client, runId: RUN, attempt: 1, runToken: 'token', role: 'admin' });

function store() {
    const saved: unknown[] = [];
    const failed: unknown[] = [];
    const s: LoginScripts = {
        get: async () => undefined,
        saveLearned: async (_s, _d, sc) => void saved.push(sc),
        markUnavailable: async () => undefined,
        clearUnavailable: async () => undefined, noteOpened: async () => undefined,
        markFailed: async (_s, _d, f) => void failed.push(f),
    };
    return { s, saved, failed };
}

const env = (open: SessionOpenResult = { status: 'open', carries: ['cookies'], durationMs: 5 }) =>
    ({
        exploreBrowser: async () => ({ status: 'observed', snapshot: 'a sign-in form', candidates: [], actionsCompleted: 1, durationMs: 1, cliCalls: 1, truncated: false }),
        openSession: async () => open,
    }) as never;

const args = (loop: ReturnType<typeof loopOf>, st: LoginScripts, guard: (t: string) => string, logs: Array<Record<string, unknown>>) => ({
    env: env(),
    loop,
    store: st,
    scope: { organizationId: 'o', environmentId: 'e', role: 'admin' },
    recipeDigest: 'd',
    baseClaimId: 'c',
    runId: RUN,
    attempt: 1,
    loginPath: '/login',
    guard,
    log: { info: (o: Record<string, unknown>) => void logs.push(o) },
});

describe('the calls the model is taught to make', () => {
    // Live: the tools took any object, the prompt named a "read" step that does not exist, and a refusal said nothing. The
    // model tried five shapes, none reached the machine, and the account was given up as unavailable.
    it('declares the closed steps of both tools, with no role to choose', async () => {
        const { client, requests } = gateway([{ text: 'done' }]);
        await loopOf(client)('p', async () => 'x');
        const [exploreTool, save] = ['explore', 'save_login'].map((n) => requests[0].call.tools.find((t: any) => t.name === n) as any);
        const steps = JSON.stringify(exploreTool.inputSchema.properties.steps);
        for (const step of ['goto', 'waitFor', 'click']) expect(steps).toContain(`"${step}"`);
        expect(exploreTool.inputSchema.required).toEqual(['steps']);
        expect(exploreTool.inputSchema.properties).not.toHaveProperty('role');
        expect(save.inputSchema.required).toEqual(['steps']);
        expect(JSON.stringify(save.inputSchema)).toContain('"fill"');
    });

    it('says what is wrong with a call, spends no round on it, and still learns', async () => {
        const wrong = [{ steps: ['goto /login'] }, { steps: [{ goto: '/login' }, { read: 'page' }] }, { steps: [{ goto: '/login' }, { read: true }] }];
        const { client, requests } = gateway([...wrong.map((input) => ({ tool: 'explore' as const, input })), { tool: 'explore', input: { steps: [{ goto: '/login' }] } }, { tool: 'save_login', input: script }]);
        const st = store();
        const r = await learnLogin(args(loopOf(client), st.s, (t) => t, []));
        expect(r).toEqual({ status: 'learned' });
        expect(st.saved).toHaveLength(1);
        expect(JSON.stringify(requests[2].call.prompt)).toContain('steps.1: not one of the allowed steps');
    });

    it('learns a sign-in page another service serves, and keeps the service with the script', async () => {
        const target = { service: 'web', port: 3000 };
        const { client, requests } = gateway([{ tool: 'explore', input: { target, steps: [{ goto: '/login' }] } }, { tool: 'save_login', input: { target, ...script } }]);
        const st = store();
        const opened: any[] = [];
        const a = args(loopOf(client), st.s, (t) => t, []);
        const r = await learnLogin({ ...a, targets: [{ service: 'api', port: 3001 }, target], env: { ...(a.env as any), openSession: async (_c: string, q: unknown) => (opened.push(q), { status: 'open', carries: ['cookies'], durationMs: 1 }) } as never });
        expect(r).toEqual({ status: 'learned' });
        expect(JSON.stringify(requests[0].call.prompt)).toContain('look at the next service');
        // The cell takes the target beside the script: its own check refuses an unknown key inside it.
        expect(opened[0]).toMatchObject({ target, script });
        expect(opened[0].script).not.toHaveProperty('target');
        expect(st.saved).toEqual([{ target, ...script }]);
    });

    it('stops answering a model that never gets the shape right', async () => {
        const { client, requests } = gateway(Array.from({ length: 30 }, () => ({ tool: 'explore' as const, input: { steps: ['x'] } })));
        const st = store();
        expect(await learnLogin(args(loopOf(client), st.s, (t) => t, []))).toEqual({ status: 'skipped', reason: 'no_script' });
        expect(requests.length).toBeLessThanOrEqual(12);
        expect(st.failed).toEqual([]);
    });
});

describe('worker login loop through the model-turn frames', () => {
    it('sends its turns as the login toolset and runs explore then save_login', async () => {
        const g = gateway([{ tool: 'explore', input: explore }, { tool: 'save_login', input: script }]);
        const calls: string[] = [];
        await loopOf(g.client)('learn', async (tool) => {
            calls.push(tool);
            return tool === 'save_login' ? 'Signed in. Done.' : 'a sign-in form';
        });
        expect(calls).toEqual(['explore', 'save_login']);
        expect(g.requests).toHaveLength(3);
        expect(g.requests.map((r) => r.toolset)).toEqual(['runtime-login-v1', 'runtime-login-v1', 'runtime-login-v1']);
        expect(g.requests[0].call.tools.map((t) => t.name).sort()).toEqual(['explore', 'save_login']);
    });

    it('learns a sign-in end to end with the real loop', async () => {
        const g = gateway([{ tool: 'explore', input: explore }, { tool: 'save_login', input: script }]);
        const st = store();
        const r = await learnLogin(args(loopOf(g.client), st.s, (t) => t, []));
        expect(r).toEqual({ status: 'learned' });
        expect(st.saved).toEqual([script]);
    });

    it('a canary in what the model would read stops the learning: nothing is saved, the model reads no error text, and the stop is logged', async () => {
        // The model asks to save after the exploration that showed the canary: the SDK hands a tool's throw back to the model, so the stop must hold anyway.
        const g = gateway([{ tool: 'explore', input: explore }, { tool: 'save_login', input: script }]);
        const st = store();
        const logs: Array<Record<string, unknown>> = [];
        const r = await learnLogin(
            args(loopOf(g.client), st.s, () => {
                throw new CanaryLeakError('llm_prompt');
            }, logs),
        );
        expect(r).toEqual({ status: 'failed', code: 'runner_failed' });
        expect(st.saved).toEqual([]);
        expect(st.failed).toEqual([]);
        expect(logs).toContainEqual(expect.objectContaining({ msg: 'login.learn.aborted', error: 'CanaryLeakError' }));
        const toolResults = JSON.stringify(g.requests.slice(1).map((r) => r.call.prompt.filter((f) => f.role === 'tool')));
        expect(toolResults).toContain('Stopped: the login cannot go on.');
        expect(toolResults).not.toMatch(/canary|CanaryLeakError/i);
    });

    it('a model that never saves leaves the account unmarked: no sign-in was tried', async () => {
        const g = gateway([{ tool: 'explore', input: explore }, { text: 'I cannot find the form.' }]);
        const st = store();
        const r = await learnLogin(args(loopOf(g.client), st.s, (t) => t, []));
        expect(r).toEqual({ status: 'skipped', reason: 'no_script' });
        expect(st.failed).toEqual([]);
    });

    it('a resumed learning sends new turn ids: the gateway\'s receipt for a turn id never meets a different body', async () => {
        // The gateway keeps one receipt per turn id with the request's fingerprint and refuses the same id with another body (409).
        const receipts = new Map<string, string>();
        const turnIds: string[][] = [];
        let durationMs = 0;
        const explored = {
            exploreBrowser: async () => ({ status: 'observed', snapshot: 'a sign-in form', candidates: [], actionsCompleted: 1, durationMs: ++durationMs, cliCalls: 1, truncated: false }),
            openSession: async () => ({ status: 'open', carries: ['cookies'], durationMs: 5 }),
        } as never;
        for (let execution = 0; execution < 2; execution++) {
            // A worker restart: the same Run and attempt, a new loop, and an exploration that answers with another duration.
            const g = gateway([{ tool: 'explore', input: explore }, { tool: 'save_login', input: script }]);
            const ids: string[] = [];
            const complete = g.client.complete;
            const client: WorkerModelTurnClient = {
                complete: async (c) => {
                    const fingerprint = JSON.stringify(c.request);
                    const held = receipts.get(c.request.scope.turnId);
                    if (held !== undefined && held !== fingerprint) throw new Error('model_turn_duplicate');
                    receipts.set(c.request.scope.turnId, fingerprint);
                    ids.push(c.request.scope.turnId);
                    return complete(c);
                },
            };
            const st = store();
            const r = await learnLogin({ ...args(loopOf(client), st.s, (t) => t, []), env: explored });
            expect(r).toEqual({ status: 'learned' });
            turnIds.push(ids);
        }
        expect(turnIds[0].filter((id) => turnIds[1].includes(id))).toEqual([]);
    });

    it('a stopped Run runs no tool and saves nothing', async () => {
        const g = gateway([{ tool: 'save_login', input: script }]);
        const st = store();
        const stop = new AbortController();
        stop.abort();
        const logs: Array<Record<string, unknown>> = [];
        const r = await learnLogin({ ...args(loopOf(g.client), st.s, (t) => t, logs), signal: stop.signal });
        expect(st.saved).toEqual([]);
        expect(r.status).not.toBe('learned');
        expect(logs).toContainEqual(expect.objectContaining({ msg: 'login.learn.aborted' }));
    });
});
