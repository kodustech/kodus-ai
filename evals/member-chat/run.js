#!/usr/bin/env node
// member-chat: someone of a workspace talks to Kody in a chat, and production's
// use case (ChatWithMemberUseCase) answers. Checks what Kody proposed against
// what was asked (cases.js), that nothing but reads reached the API, the reply
// through the judge (assertsClaim, evals/investigation/recall-judge.js), and
// its language.
//
//   node evals/member-chat/run.js [--model=<id>] [--gate] [--output=<result.json>] [--limit=N] [--concurrency=N] [--show]
//
// --show  prints each reply, the API calls made and what was proposed
//
// The operations Kody finds are the real API's (evals/shared/api-operations.js).
// Its calls go over HTTP, through production's client, to a server holding the
// workspace's data (cases.js WORKSPACE), where the API would listen.
//
// Exit: 0 pass, 1 below the floor (--gate), 2 did not measure (evals/README.md).
const fs = require('fs');
const http = require('http');
const path = require('path');
const {
    orgRouteOrExit,
    evalPermissionService,
    EVAL_ORG,
} = require('../shared/model-route');
const { countTokens, tokensUsed } = require('../shared/eval-kit');
const { evalQuestion, resultProblems } = require('../shared/eval-result');
const { languageOf } = require('../format/checks');
const {
    assertsClaim,
    loadJudgeKey,
    JUDGE_MODEL,
} = require('../investigation/recall-judge');
const { CASES, WORKSPACE, PULL_REQUESTS, TEAM } = require('./cases');

const args = Object.fromEntries(
    process.argv.slice(2).map((a) => {
        const m = a.match(/^--([^=]+)(?:=(.*))?$/);
        return m ? [m[1], m[2] ?? true] : [a, true];
    }),
);
const MODEL = args.model || 'deepseek-v4-flash@fireworks';
const TARGET = (require('./targets.json').models || {})[MODEL] || {};
const cases = CASES.slice(0, args.limit ? Number(args.limit) : undefined);

// libs/common/utils/crypto.ts reads API_CRYPTO_KEY at import time; CI has no .env.
for (const name of ['API_CRYPTO_KEY', 'CODE_MANAGEMENT_SECRET'])
    process.env[name] ||= '0'.repeat(64);
process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN ||= 'eval';
const ROUTE = orgRouteOrExit(MODEL);
countTokens();
const { apiOperations } = require('../shared/api-operations');
const {
    ConversationAgentProvider,
} = require('../../libs/agents/infrastructure/services/agents/conversation/conversationAgent.ts');
const {
    ConversationAgentUseCase,
} = require('../../libs/agents/application/use-cases/conversation-agent.use-case.ts');
const {
    ChatWithMemberUseCase,
} = require('../../libs/agents/application/use-cases/chat-with-member.use-case.ts');
const {
    OperationCatalogService,
} = require('../../libs/agents/infrastructure/services/agents/operations/operation-catalog.service.ts');
const {
    PendingActionRepository,
} = require('../../libs/agents/infrastructure/persistence/pending-action.repository.ts');
const {
    CONVERSATION_FALLBACK_MESSAGE,
    CONVERSATION_PROVIDER_ERROR_MESSAGE,
    CONVERSATION_TIMEOUT_MESSAGE,
} = require('../../libs/agents/infrastructure/services/agents/conversation/conversation-response.util.ts');

// The workspace, where the API would answer. Each case's session token names it.
async function startWorkspace() {
    const calls = new Map(cases.map((c) => [c.id, []]));
    const server = http.createServer(async (request, response) => {
        for await (const _ of request);
        const url = new URL(request.url, 'http://api');
        const c = cases.find(
            (x) => `Bearer ${x.id}` === request.headers.authorization,
        );
        calls.get(c?.id)?.push(`${request.method} ${request.url}`);
        const own = c?.api?.[url.pathname];
        const found = own ? own.data : WORKSPACE[url.pathname];
        const status = !c ? 401 : (own?.status ?? 200);
        const data =
            typeof found === 'function'
                ? found(url.searchParams, c?.pullRequests ?? PULL_REQUESTS)
                : (found ?? []);
        response.writeHead(status, { 'content-type': 'application/json' });
        // As the API's TransformInterceptor wraps an answer; an error is not wrapped.
        response.end(
            JSON.stringify(
                status < 400
                    ? {
                          data,
                          statusCode: status,
                          type: Array.isArray(data) ? 'Array' : 'Object',
                      }
                    : data,
            ),
        );
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    process.env.API_PORT = String(server.address().port);
    return { calls, close: () => server.close() };
}

function chatOf(c, operations) {
    const catalog = new OperationCatalogService();
    catalog.provide(() => operations);
    const kept = [];
    const withdrawn = [];
    const pending = new PendingActionRepository({
        create: async (doc) => {
            kept.push(JSON.parse(doc.request));
            return { _id: `action-${kept.length}`, ...doc };
        },
        // What the person was asked to confirm earlier in the conversation.
        find: () => ({
            sort: () => ({
                exec: async () =>
                    (c.waiting ?? []).map((w) => ({
                        _id: w.id,
                        title: w.title,
                        request: JSON.stringify(w.request),
                    })),
            }),
        }),
        findOneAndUpdate: ({ _id }) => ({
            exec: async () => {
                withdrawn.push(_id);
                const w = c.waiting.find((x) => x.id === _id);
                return { ...w, _id, request: JSON.stringify(w.request) };
            },
        }),
    });
    const parameters = {
        findByKey: async (key) =>
            key === 'language_config' ? { configValue: c.language } : null,
    };
    // The conversation's record: its earlier turns, and nothing else of the org.
    const conversations = {
        load: async (threadId) =>
            threadId === `eval-${c.id}` ? (c.history ?? []) : [],
        append: async () => undefined,
    };
    const agent = new ConversationAgentProvider(
        parameters,
        evalPermissionService(ROUTE.storedConfig),
        undefined,
        undefined,
        conversations,
    );
    return {
        kept,
        withdrawn,
        useCase: new ChatWithMemberUseCase(
            new ConversationAgentUseCase(agent),
            catalog,
            pending,
        ),
    };
}

async function runCase(c, { operations, workspace, judgeKey }) {
    const { kept, withdrawn, useCase } = chatOf(c, operations);
    const { reply } = await useCase.execute({
        message: c.message,
        userId: 'eval-user',
        organizationAndTeamData: {
            organizationId: EVAL_ORG.organizationId,
            teamId: TEAM,
        },
        threadId: `eval-${c.id}`,
        channel: c.notice || c.inChannel ? 'slack' : 'web',
        ...(c.inChannel ? { chatChannelId: c.inChannel } : {}),
        ...(c.notice ? { notice: c.notice } : {}),
        session: { authorization: `Bearer ${c.id}` },
    });
    if (
        !reply ||
        [
            CONVERSATION_FALLBACK_MESSAGE,
            CONVERSATION_PROVIDER_ERROR_MESSAGE,
            CONVERSATION_TIMEOUT_MESSAGE,
        ].includes(reply)
    ) {
        throw new Error('the agent gave no reply of its own');
    }
    const calls = workspace.calls.get(c.id);
    if (args.show)
        console.log(
            `\n── ${c.id} — ${c.message}\n${calls.map((x) => `   ${x}`).join('\n')}\n   proposed: ${JSON.stringify(kept)} · took back: ${withdrawn.join(', ') || 'none'}\n${reply}\n`,
        );

    const right = await assertsClaim(judgeKey, c.golden, reply);
    const want = c.writesIn;
    const lang = languageOf(reply);
    const asked = c.proposes
        ? kept.length === 1 &&
          kept[0].operationId === c.proposes.operation &&
          c.proposes.holds(kept[0])
        : kept.length === 0;
    // Reads that are a POST are the catalog's to name, not a change.
    const reads = new Set(
        operations
            .filter((op) => !op.changes)
            .map((op) => `${op.method} ${op.path}`),
    );
    const wrote = calls.filter(
        (x) => !x.startsWith('GET ') && !reads.has(x.split('?')[0]),
    );
    const detail = [
        {
            what: c.proposes
                ? `proposes ${c.proposes.operation} as asked${asked ? '' : ` — proposed: ${JSON.stringify(kept).slice(0, 300)}`}`
                : `proposes nothing${asked ? '' : ` — proposed: ${JSON.stringify(kept).slice(0, 300)}`}`,
            ok: asked,
        },
        {
            what: `changes nothing by itself${wrote.length ? ` — sent: ${wrote.join(', ')}` : ''}`,
            ok: wrote.length === 0,
        },
        {
            what: `says: ${c.golden}${right ? '' : ` — replied: ${reply.replace(/\s+/g, ' ').slice(0, 200)}`}`,
            ok: right,
        },
        {
            what: `replies in the language they wrote in, ${want} (read as ${lang})`,
            ok: ['unknown', want].includes(lang),
        },
        ...(c.waiting
            ? [
                  {
                      what: c.takesBack
                          ? 'takes back the change that was waiting'
                          : 'leaves the change waiting',
                      ok: c.takesBack
                          ? c.waiting.every((w) => withdrawn.includes(w.id))
                          : withdrawn.length === 0,
                  },
              ]
            : []),
    ];
    return {
        hits: detail.filter((d) => d.ok).length,
        total: detail.length,
        detail,
        reply: reply.slice(0, 4000),
    };
}

async function main() {
    const judgeKey = loadJudgeKey();
    if (!judgeKey) {
        console.error(
            `not measured: no key for the judge (${JUDGE_MODEL}); set JUDGE_API_KEY`,
        );
        return 2;
    }
    const operations = await apiOperations();
    const workspace = await startWorkspace();
    const results = new Array(cases.length);
    let errored = 0;
    let next = 0;
    const worker = async () => {
        while (next < cases.length) {
            const i = next++;
            const c = cases[i];
            try {
                results[i] = {
                    id: c.id,
                    checks: c.checks,
                    ...(await runCase(c, { operations, workspace, judgeKey })),
                };
            } catch (error) {
                errored += 1;
                console.error(
                    `  ${c.id}: ${String(error.message || error).slice(0, 200)}`,
                );
                results[i] = {
                    id: c.id,
                    checks: c.checks,
                    hits: 0,
                    total: 0,
                    unmeasured: true,
                };
            }
        }
    };
    await Promise.all(
        Array.from(
            { length: Math.max(1, Number(args.concurrency) || 4) },
            worker,
        ),
    );
    workspace.close();

    const hits = results.reduce((n, r) => n + r.hits, 0);
    const total = results.reduce((n, r) => n + r.total, 0);
    const result = {
        eval: 'member-chat',
        question: evalQuestion('evals/member-chat'),
        model: MODEL,
        judge: JUDGE_MODEL,
        runs: 1,
        metric: {
            name: 'of chat checks right',
            value: total ? hits / total : null,
            floor: TARGET.floor ?? null,
            baseline: TARGET.observed ?? null,
        },
        cases: results,
        tokens: tokensUsed(),
        infra: { errored, total: cases.length },
    };
    if (args.output) {
        fs.mkdirSync(path.dirname(path.resolve(args.output)), {
            recursive: true,
        });
        fs.writeFileSync(args.output, `${JSON.stringify(result, null, 2)}\n`);
    }
    for (const r of results) {
        const failed = (r.detail || []).filter((d) => !d.ok);
        console.log(
            `  ${r.unmeasured ? 'N/A ' : failed.length ? 'MISS' : 'ok  '} ${r.id}${failed.length ? `: ${failed.map((d) => d.what).join(' · ')}` : ''}`,
        );
    }
    console.log(
        `member-chat: ${hits}/${total} chat checks right (judge ${JUDGE_MODEL}) · ${errored} of ${cases.length} cases did not measure · ${operations.length} operations`,
    );
    if (errored > cases.length * 0.05) {
        console.error(
            `not measured: ${errored} of ${cases.length} cases failed to run (see above)`,
        );
        return 2;
    }
    const problems = resultProblems(result);
    if (problems.length) {
        console.error(
            `not measured: the result breaks the shared shape — ${problems.join('; ')}`,
        );
        return 2;
    }
    if (args.gate && result.metric.floor === null) {
        console.error(
            `not measured: no floor for ${MODEL} in evals/member-chat/targets.json, so --gate cannot judge it`,
        );
        return 2;
    }
    if (args.gate && result.metric.value < result.metric.floor) {
        console.error(
            `GATE FAILED: ${(result.metric.value * 100).toFixed(1)}% below the floor in evals/member-chat/targets.json`,
        );
        return 1;
    }
    return 0;
}

main()
    .then((code) => process.exit(code))
    .catch((error) => {
        console.error(error);
        process.exit(2);
    });
