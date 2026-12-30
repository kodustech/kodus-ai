#!/usr/bin/env node
// Paced scripted model for the deep scan load test (load.js). An
// OpenAI-compatible server that answers like evals/shared/fake-llm-server.js,
// with what a load needs and the wiring smoke does not:
//   - it answers after LATENCY_MS (± a third), the time a real model takes;
//   - an agent explores STEPS times before it submits, reading a file the
//     prompt names, so each conversation grows the way a lens's does;
//   - it keeps no per-request state, so its own memory stays flat.
// Runs in its own process so the scan's process measures only the scan.
//
//   PORT=48200 LATENCY_MS=4000 STEPS=12 node evals/security-scan/load/model.js
const http = require('http');
const { instanceOf } = require('../../shared/fake-llm-server');

const PORT = Number(process.env.PORT || 48200);
const LATENCY_MS = Number(process.env.LATENCY_MS ?? 4000);
const STEPS = Number(process.env.STEPS ?? 12);
const DONE_TOOL = /^(submit|done|final|finish|report)/i;
const EXPLORE = [/read/i, /grep|search/i, /list|find/i];
const PATH_IN_PROMPT = /[\w./-]+\.(?:py|go|ts|js|java|rb|yaml|yml|toml|json)\b/g;
const THINKING = 'Tracing where the value comes from and which check holds before this call. '.repeat(20);

const stats = { requests: 0, inFlight: 0, maxInFlight: 0, bytesIn: 0 };

function text(body) {
    return (body.messages || [])
        .map((m) => (Array.isArray(m.content) ? m.content.map((p) => p?.text ?? '').join('\n') : String(m.content ?? '')))
        .join('\n');
}

function argsFor(tool, prompt, step) {
    const params = tool.function.parameters || {};
    const args = instanceOf(params, params) || {};
    const paths = [...new Set(prompt.match(PATH_IN_PROMPT) || [])];
    const fill = (args) => { for (const key of Object.keys(args)) {
        if (/path|file/i.test(key) && paths.length) args[key] = paths[step % paths.length];
        else if (/pattern|query|regex/i.test(key)) args[key] = 'request|header|token';
        else if (/^repo/i.test(key)) delete args[key];
        else if (/line|start|end|limit|offset/i.test(key) && typeof args[key] === 'number') args[key] = key.match(/end|limit/i) ? 200 : 1;
        else if (Array.isArray(args[key])) {
            for (const v of args[key]) if (v && typeof v === 'object') fill(v);
        } else if (args[key] && typeof args[key] === 'object') fill(args[key]);
    } };
    fill(args);
    return args;
}

function decide(body) {
    const tools = (body.tools || []).filter((t) => t?.function?.name);
    const choice = body.tool_choice;
    if (tools.length && choice && typeof choice === 'object' && choice.function?.name) {
        const tool = tools.find((t) => t.function.name === choice.function.name) || tools[0];
        return { tool, args: instanceOf(tool.function.parameters || {}, tool.function.parameters || {}) || {} };
    }
    if (tools.length && choice !== 'none') {
        const done = tools.find((t) => DONE_TOOL.test(t.function.name));
        const explore = tools.filter((t) => t !== done);
        const step = (body.messages || []).filter((m) => m.role === 'tool').length;
        if (explore.length && (step < STEPS || !done)) {
            const tool = EXPLORE.map((p) => explore.find((t) => p.test(t.function.name))).find(Boolean) || explore[0];
            return { tool, args: argsFor(tool, text(body), step), thinking: THINKING };
        }
        if (done) return { tool: done, args: argsFor(done, text(body), 0) };
    }
    const schema = body.response_format?.json_schema?.schema;
    return { text: schema ? JSON.stringify(instanceOf(schema, schema)) : '{}' };
}

function completion(body, d, seq, promptChars) {
    const message = { role: 'assistant', content: d.text ?? d.thinking ?? null };
    if (d.tool) message.tool_calls = [{ id: `call_${seq}`, type: 'function', function: { name: d.tool.function.name, arguments: JSON.stringify(d.args) } }];
    return {
        id: `chatcmpl-load-${seq}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: body.model || 'eval-fake',
        choices: [{ index: 0, message, finish_reason: d.tool ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: Math.ceil(promptChars / 4), completion_tokens: 400, total_tokens: Math.ceil(promptChars / 4) + 400 },
    };
}

function send(res, body, c) {
    if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(c));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const ch = c.choices[0];
    const base = { id: c.id, object: 'chat.completion.chunk', created: c.created, model: c.model };
    const delta = { role: 'assistant' };
    if (ch.message.content !== null) delta.content = ch.message.content;
    if (ch.message.tool_calls) delta.tool_calls = ch.message.tool_calls.map((call, index) => ({ index, ...call }));
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: ch.finish_reason }], usage: c.usage })}\n\n`);
    res.end('data: [DONE]\n\n');
}

let seq = 0;
http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/stats') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(stats));
    }
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
        let body;
        try {
            body = JSON.parse(raw || '{}');
        } catch {
            res.writeHead(400);
            return res.end();
        }
        stats.requests++;
        stats.bytesIn += raw.length;
        stats.inFlight++;
        stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
        const c = completion(body, decide(body), ++seq, raw.length);
        raw = '';
        const wait = LATENCY_MS * (2 / 3 + Math.random() * 2 / 3);
        setTimeout(() => {
            stats.inFlight--;
            send(res, body, c);
        }, wait);
    });
}).listen(PORT, '127.0.0.1', () => console.log(`load model on http://127.0.0.1:${PORT}/v1 (latency ${LATENCY_MS}ms, ${STEPS} steps)`));
