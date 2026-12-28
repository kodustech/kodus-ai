// Kody Runtime browser runner (ADR-071). One container per probe round, on
// the claim network, under gVisor, as its own user with a read-only root.
// stdin: the job (steps, viewport, clock, origin, timeoutMs), checked again
// here. stdout: one tar stream with result.json, screenshot-N.png,
// video.webm, trace.zip and har.json in full mode. stderr: the runner's own log lines.
//
// The page may only reach the app's service: Chromium resolves no other name
// (--host-resolver-rules); a request to its own machine (127.0.0.1, localhost)
// or the app's host on another port is fetched from that service at that port,
// as is a compose service of the claim (http://api:8080) or a loopback port the
// claim's compose file publishes for another service (the job's `network`,
// service-routes.mjs); a public third-party host is aborted, anything else
// (a name the claim has no service for, https, credentials) ends the round; service
// workers and downloads are off. The container network is the outer
// lock (the cell's egress refuses this container as a source).

import { chromium } from 'playwright-core';

import { JobError } from './steps.mjs';
import { TAR_END, tarEntry } from './tar.mjs';
import { runJob } from './run-job.mjs';
import { networkDenialExit } from './network-guard.mjs';
import { runExplore } from './explore-job.mjs';
import { runLogin, SessionLoginError } from './login-job.mjs';
import { parseRunnerJob, runnerDeadlineMs } from './runner-job.mjs';

const MAX_JOB_BYTES = 1 << 20;
const log = (event, extra = {}) => process.stderr.write(JSON.stringify({ event, ...extra }) + '\n');

async function readJob() {
    const chunks = [];
    let size = 0;
    for await (const c of process.stdin) {
        size += c.length;
        if (size > MAX_JOB_BYTES) throw new JobError('job too large');
        chunks.push(c);
    }
    return parseRunnerJob(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

async function writeOut(chunks) {
    for (const c of chunks) {
        if (!process.stdout.write(c)) await new Promise((r) => process.stdout.once('drain', r));
    }
}

async function main() {
    const dispatch = await readJob();
    // The cell also kills the container; retain a process ceiling if cleanup or stdout hangs.
    const hard = setTimeout(() => { log('runner.deadline'); process.exit(3); }, runnerDeadlineMs(dispatch));
    hard.unref();
    try {
        if (dispatch.mode === 'login') {
            // The session leaves only as session.json, read by the cell's login mode alone; stderr never carries a value.
            let out;
            try {
                out = { ok: true, ...(await runLogin(dispatch, { chromium })) };
            } catch (e) {
                if (!(e instanceof SessionLoginError)) throw e;
                out = { ok: false, code: e.code, ...(e.step === undefined ? {} : { step: e.step }) };
                log('login.failed', { code: e.code, step: e.step });
            }
            await writeOut([...tarEntry('session.json', Buffer.from(JSON.stringify(out))), TAR_END]);
            return;
        }
        if (dispatch.mode === 'explore') {
            const result = await runExplore(dispatch.request, { origin: dispatch.origin, network: dispatch.network, chromium, storageState: dispatch.storageState, privacyMask: dispatch.privacyMask });
            await writeOut([...tarEntry('exploration.json', Buffer.from(JSON.stringify(result))), TAR_END]);
            log('exploration.done', { status: result.status, actionsCompleted: result.actionsCompleted, cliCalls: result.cliCalls });
            return;
        }
        const { result, files } = await runJob(dispatch.job, { chromium, log });
        const chunks = [...tarEntry('result.json', Buffer.from(JSON.stringify(result)))];
        for (const [name, data] of files) chunks.push(...tarEntry(name, data));
        chunks.push(TAR_END);
        await writeOut(chunks);
        log('runner.done', { steps: result.steps.length, failed: result.steps.filter((s) => !s.ok).length, files: files.length });
    } finally { clearTimeout(hard); }
}

main().catch((e) => {
    // A refused job is the probe's fault (exit 2); anything else the runner's (exit 1). A network denial names its
    // category by its exit status (networkDenialExit), never by the URL: the cell maps the status back.
    const denial = networkDenialExit(e);
    log(e instanceof JobError ? 'job.refused' : 'runner.failed', { err: String(e?.message ?? e).slice(0, 500), ...(denial ? { category: e.category } : {}) });
    process.exit(denial ?? (e instanceof JobError ? 2 : 1));
});
