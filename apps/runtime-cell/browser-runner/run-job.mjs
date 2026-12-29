// Browser orchestration is separate from the stdin/tar entry point so its
// security and recording policy can be tested without a host browser.
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { checkJob, GOTO_TIMEOUT_MS, JobError, kindOf, LOGIN_GRACE_MS, MAX_SCREENSHOTS, playSteps, SIGNED_IN_TIMEOUT_MS } from './steps.mjs';
import { maskInit, maskValuesOf } from './privacy-mask.mjs';
import { LoginError, maskerOf, scrubHar, sessionState, setCookieValuesOf, signIn } from './login.mjs';
import {disabledFeatures,resolverRules} from './app-host.mjs';
import {installNetworkGuard,NetworkPolicyError,onLoginWall,publicThirdParty,DRAIN_TIMEOUT_MS} from './network-guard.mjs';

const MAX_NETWORK = 200;
/** The most requests held at once, files included: a file is let go as soon as it loads, so only a page with this many pending or failed reaches it. */
const MAX_TRACKED = 2_000;
/** The most distinct paths of loaded files remembered, and the most reported (the cell keeps 200 requests, maxEntries). */
const MAX_FILES = 2_000;
const MAX_SERVED_FILES = 200;
/** The page's static files: one that loaded is not part of the round's network (observeNetwork), only of its coverage. */
const STATIC_TYPES = new Set(['script', 'stylesheet', 'image', 'font', 'media']);
const isStatic = (request) => { try { return STATIC_TYPES.has(request.resourceType?.()); } catch { return false; } };
/**
 * Which loaded files are reported first when there are more than fit: a path without an extension (`/api/avatar/1`) is a
 * route of the app, an image or media file may be one it generates (`/charts/7.png`), the rest are the build's chunks.
 */
const fileRank = ({ type, url }) => (!/\.[^/]*$/.test(new URL(url).pathname) ? 0 : type === 'image' || type === 'media' ? 1 : 2);
const MAX_LINES = 500;
const MAX_TEXT = 2_048;
/** Stopping the trace of a run that already failed must not hold the round. */
const TRACE_STOP_MS = 5_000;
const MAX_VERSION = 64;

/** The steps of a run that stopped: those played, the one cut short, the rest skipped. */
function closeOutSteps(job, played, nowMs, hardError) {
    const steps = [...played];
    for (let index = steps.length; index < job.steps.length; index++) {
        const kind = kindOf(job.steps[index]);
        if (index === played.length) {
            const startMs = played.at(-1)?.endMs ?? 0;
            steps.push({ index, kind, ok: false, startMs, endMs: Math.max(startMs, nowMs), error: hardError });
        } else {
            const at = steps.at(-1).endMs;
            steps.push({ index, kind, ok: false, startMs: at, endMs: at, error: 'skipped' });
        }
    }
    return steps;
}

const failureText = (e) => `runner failed: ${String(e?.message ?? e).slice(0, MAX_TEXT - 16)}`;

/**
 * Both modes measure requests directly; a response is complete only after its body finishes.
 * A script, stylesheet, image, font or media file the app served (status under 400) is not measured: a built app of
 * hundreds of chunks passed MAX_NETWORK on its first page and every round of it was dropped as incomplete, and the chunk
 * names carry the build's hash, so they differ between base and PR in every round. One that fails is measured as before.
 * The ones the app itself served are returned apart (servedFiles), for coverage alone: a route of the app may answer an image.
 */
function observeNetwork(context, now, origin, unmeasured = () => false) {
    const app = new URL(origin);
    const kept = new Set();
    const files = new Map();
    const requests = new WeakMap();
    let measured = 0;
    let truncated = false;
    let stopped = false;
    let activityAt = now();
    let pending = 0;
    let endingAt = Infinity;
    /** A loaded file of the app's own origin, once per path, without its query. */
    const served = ({ record, status, request }) => {
        let url; try { url = new URL(record.url); } catch { return; }
        const key = `${record.method} ${url.pathname}`;
        if (url.origin !== app.origin || files.has(key) || files.size >= MAX_FILES) return;
        files.set(key, { type: request.resourceType(), method: record.method, url: url.origin + url.pathname, status, at: record.at });
    };
    // The page's main document was replaced: Chromium drops what the old page still had in flight and Playwright may never
    // say how it ended, so an image asked for just before a "goto" lost the whole round.
    const leave = (navigation) => {
        for (const tracked of kept) {
            if (tracked.settled || tracked.left || tracked.request === navigation) continue;
            tracked.left = true; pending--;
        }
    };
    const replacesPage = (request, status) => {
        try { return status !== 204 && status !== 205 && request.isNavigationRequest() && request.frame().parentFrame() === null; } catch { return false; }
    };
    const onRequest = (request) => {
        if (stopped) return;
        const method = request.method();
        const url = request.url();
        // A public third-party host is aborted by the guard (network-guard.mjs): no measurement of the app.
        try { if (publicThirdParty(new URL(url), app)) return; } catch { /* an unparsable URL is measured, and refused, as before */ }
        const file = isStatic(request);
        if ((!file && measured >= MAX_NETWORK) || kept.size >= MAX_TRACKED || method.length > 16 || url.length > 2_048) { truncated = true; return; }
        const record = { method, url, at: now(), complete: false };
        activityAt = record.at; pending++;
        const tracked = { record, file, settled: false, left: false, request };
        if (!file) measured++;
        kept.add(tracked); requests.set(request, tracked);
    };
    const onResponse = (response) => {
        if (stopped) return;
        const tracked = requests.get(response.request());
        activityAt = now();
        const status = response.status();
        if (tracked && Number.isInteger(status) && status >= 100 && status <= 599) tracked.status = status;
        if (replacesPage(response.request(), status)) leave(response.request());
    };
    const onFinished = (request) => {
        if (stopped) return;
        const tracked = requests.get(request);
        if (!tracked || tracked.settled) return;
        tracked.settled = true; if (!tracked.left) pending--; activityAt = now();
        if (tracked.status === undefined) return;
        if (tracked.file && tracked.status < 400) { kept.delete(tracked); served(tracked); return; }
        Object.assign(tracked.record, { complete: true, status: tracked.status, ms: Math.max(0, now() - tracked.record.at) });
    };
    const cancelled = (request) => { try { return request.failure()?.errorText === 'net::ERR_ABORTED'; } catch { return false; } };
    // Explicitly retain failure as unknown, even if response headers arrived first.
    const onFailed = (request) => {
        if (stopped) return;
        const tracked = requests.get(request);
        if (tracked && !tracked.settled) { tracked.settled = true; if (!tracked.left) pending--; activityAt = now(); }
        if (!tracked) return;
        tracked.record.complete = false; delete tracked.record.status; delete tracked.record.ms;
        // The guard aborted it (and counts it), or the page gave it up while the guard still fetched it: not measured, so not held.
        // So is one the page itself cancelled after its answer began (a connection check that reads only the headers, a search
        // typed over): an app does it on every load, and holding it lost every round of that app.
        // Nor does it count towards the network cap: a page that polls and cancels would fill it with requests nobody measures.
        if ((tracked.left || unmeasured(request) || cancelled(request)) && kept.delete(tracked) && !tracked.file) measured--;
    };
    context.on('request', onRequest);
    context.on('response', onResponse);
    context.on('requestfinished', onFinished);
    context.on('requestfailed', onFailed);
    const finish = () => {
        stopped = true;
        context.off('request', onRequest); context.off('response', onResponse);
        context.off('requestfinished', onFinished); context.off('requestfailed', onFailed);
        // A subresource the guard aborted without a denial (failed, timed out, still in flight) is counted by the guard,
        // not measured here: the page never got it, and it must not make the round's network incomplete. Nor must one the
        // page sent after its last step (a dashboard keeps calling its API) that had no time to be answered, nor one of a
        // page a later navigation replaced (leave). One sent before the last step by the page still open, and never
        // settled, is the app's own silence: the round stays incomplete.
        const late = ({ request, record, settled }) => !settled && record.at >= endingAt && !request.isNavigationRequest?.();
        const over = (tracked) => { try { return late(tracked) || (tracked.left && !tracked.settled) || unmeasured(tracked.request); } catch { return false; } };
        const network = [...kept].filter((tracked) => !over(tracked)).map(({ record }) => record);
        if (network.length > MAX_NETWORK) { network.length = MAX_NETWORK; truncated = true; }
        const servedFiles = [...files.values()].sort((a, b) => fileRank(a) - fileRank(b)).slice(0, MAX_SERVED_FILES).map(({ type: _, ...file }) => file);
        return { network, networkComplete: !truncated && network.every((r) => r.complete), networkTruncated: truncated, ...(servedFiles.length ? { servedFiles } : {}) };
    };
    return { finish, async drain(deadline, sleep) {
        // A short quiet window lets already queued body-completion events arrive.
        // A request still in flight (the page's fetch after the last click) is
        // waited for up to DRAIN_TIMEOUT_MS, so the wait never outlives a
        // polling page or an unfinished request by more than that. A failed
        // request makes the round's network incomplete, and the cell drops
        // that round whole (internal/browser capture.go).
        const startedAt = now();
        endingAt = startedAt;
        const quietUntil = Math.min(deadline, startedAt + 250);
        const pendingUntil = Math.min(deadline, startedAt + DRAIN_TIMEOUT_MS + 250);
        for (;;) {
            const until = pending ? pendingUntil : quietUntil;
            if (now() >= until) break;
            await sleep(Math.min(50, until - now()));
            if (!pending && now() - Math.max(activityAt, startedAt) >= 100) break;
        }
    } };
}

/** One isolated page. The caller owns Chromium injection and the outer process hard deadline. */
export async function runJob(raw, { chromium, now: clock = () => performance.now(), workRoot = '/tmp', log = () => {}, setTimer = setTimeout, clearTimer = clearTimeout, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
    const job = checkJob(raw);
    const full = job.evidence === 'full';
    // The test user's login (login.mjs): its values are masked in everything returned, and it keeps no trace.
    // The privacy mask's values (the open accounts' emails and local parts) are masked there too.
    const hidden = [...new Set([...(job.privacyMask ?? []), ...maskValuesOf(job.login?.email)])];
    // The page mask ignores case; the text masker does not, so it gets each email in the three cases. A local part (no
    // "@") is masked as a whole token only, as plain substring it would rewrite "/admin/users" in the round's URLs.
    const textHidden = [...new Set(hidden.filter((v) => v.includes('@')).flatMap((v) => [v, v.toLowerCase(), v.toUpperCase()]))];
    const localHidden = hidden.filter((v) => !v.includes('@'));
    const mask = maskerOf(job.login, textHidden, localHidden);
    const signed = Boolean(job.login || job.storageState);
    const t0Epoch = Date.now();
    const t0 = clock();
    // Result times are integer milliseconds on the Go side; keep a monotonic clock.
    const now = () => Math.max(0, Math.floor(clock() - t0));
    // When the round must be over, in ms since t0; moved once, when a sign-in ends.
    let deadline = job.timeoutMs + (job.login ? LOGIN_GRACE_MS : 0);
    const work = await mkdtemp(join(workRoot, 'run-'));
    let browser; let context; let networkGuard; let traceStarted = false; let ended = false;
    let steps; let videoStartMs; let network; let finishNetwork; let browserVersion; let pageOpen = false;
    const played = [];
    const shots = [];
    const consoleLines = [];
    const listeners = [];
    const active = () => { networkGuard?.check(); if (ended || now() >= deadline) throw new Error('runner deadline'); };
    let rejectDenied;
    const denied = new Promise((_,reject)=>{rejectDenied=(category)=>reject(new NetworkPolicyError(category));});
    let expire;
    const expired = new Promise((_, reject) => { expire = () => { ended = true; reject(new Error('runner deadline')); }; });
    let timer = setTimer(expire, Math.max(1, deadline - now()));
    const execute = async () => {
        active();
        browser = await chromium.launch({
            chromiumSandbox: false,
            timeout: Math.max(1, deadline - now()),
            args: [
                '--disable-dev-shm-usage',
                resolverRules,
                '--disable-background-networking', '--disable-component-update', '--disable-default-apps', '--disable-sync', '--no-first-run',
                disabledFeatures('Translate', 'OptimizationHints', 'MediaRouter'),
            ],
        });
        try { browserVersion = String(browser.version?.() ?? '').slice(0, MAX_VERSION) || undefined; } catch { browserVersion = undefined; }
        // A launch/context resolving after the outer deadline still owns a process to close.
        if (ended) { await browser.close(); browser = undefined; active(); }
        active();
        const blockedHosts=new Set();
        const onBlocked=host=>{if(blockedHosts.size<32&&!blockedHosts.has(host)){blockedHosts.add(host);log('network.blocked',{host:host.slice(0,253)});}};
        const baseOptions = { viewport: job.viewport, deviceScaleFactor: 1, locale: 'en-US', timezoneId: 'UTC', colorScheme: 'light', reducedMotion: 'reduce', serviceWorkers: 'block', acceptDownloads: false };
        // Signed in once on a context nothing records; the recorded one starts from that state, so base and PR share it.
        let storageState = job.storageState; let loginFailure;
        if (job.login) {
            try {
                storageState = await signIn({ browser, login: job.login, origin: job.origin, options: baseOptions, timeout: Math.max(1, Math.min(GOTO_TIMEOUT_MS, deadline - now())), signedInTimeout: () => Math.max(1, Math.min(SIGNED_IN_TIMEOUT_MS, deadline - now())), guard: { network: job.network, remaining: () => deadline - now(), onDenied: rejectDenied, onBlocked } });
            } catch (e) {
                if (!(e instanceof LoginError)) throw e;
                loginFailure = e;
            }
            active();
            // The steps get the probe's own time from here, inside the round's bound; the recording starts below, so it stays as long.
            deadline = Math.min(deadline, now() + job.timeoutMs);
            clearTimer(timer);
            timer = setTimer(expire, Math.max(1, deadline - now()));
        }
        context = await browser.newContext({
            ...baseOptions,
            ...(storageState ? { storageState } : {}),
            ...(full ? { recordVideo: { dir: join(work, 'video'), size: job.viewport }, recordHar: { path: join(work, 'har.json'), content: 'embed', mode: 'full' } } : {}),
        });
        // The account's email never shows in a recorded page: the init script runs in every frame before the page's own code, on base and PR alike.
        const init = maskInit(hidden);
        if (init) { await context.addInitScript(init.script, init.arg); active(); }
        if (ended) { await context.close(); context = undefined; active(); }
        active();
        const observed = observeNetwork(context, now, job.origin, (request) => networkGuard?.unmeasured(request) ?? false);
        finishNetwork = observed.finish;
        if (job.clock) { await context.clock.setFixedTime(new Date(job.clock)); active(); }
        // A public third-party host the page asked for (CDN, tag manager) was aborted: named once, host only.
        networkGuard=await installNetworkGuard(context,{origin:job.origin,network:job.network,remaining:()=>deadline-now(),onDenied:rejectDenied,onBlocked});
        active();
        // A trace holds DOM snapshots the page mask does not cover: a round with a login or a mask never records one.
        if (full && !signed && !hidden.length) { await context.tracing.start({ screenshots: true, snapshots: true, sources: false }); traceStarted = true; active(); }
        const page = await context.newPage(); active();networkGuard.bindPage(page);
        pageOpen = true;
        if (full) videoStartMs = now();
        const onConsole = (m) => { if (!ended && consoleLines.length < MAX_LINES) consoleLines.push({ level: m.type().slice(0, 16), text: m.text().slice(0, MAX_TEXT), at: now() }); };
        const onError = (e) => { if (!ended && consoleLines.length < MAX_LINES) consoleLines.push({ level: 'error', text: String(e?.message ?? e).slice(0, MAX_TEXT), at: now() }); };
        page.on('console', onConsole); page.on('pageerror', onError);
        listeners.push(() => { page.off('console', onConsole); page.off('pageerror', onError); });
        const shoot = async () => {
            active();
            if (shots.length >= MAX_SCREENSHOTS) return undefined;
            const n = shots.length;
            const png = await page.screenshot({ animations: 'disabled', caret: 'hide', scale: 'css', timeout: Math.max(1, Math.min(10_000, deadline - now())) });
            active(); shots.push(png); return n;
        };
        // The login did not hold: no step runs on a page that is not signed in; the round ends with the code (never the page's message).
        if (loginFailure) throw loginFailure;
        steps = await playSteps({ steps: job.steps, origin: job.origin, page, shoot, now, deadline, checkActive:active, out: played });
        active();
        // Steps failed and the page is a login wall: nothing of the app was tested, on either side. After the test user's login
        // that is a login failure; otherwise the round is refused like a redirect to a login route (never a result to compare).
        if (steps.some((s) => !s.ok) && await onLoginWall(page)) {
            if (job.login) throw new LoginError('still_on_login');
            throw new NetworkPolicyError('login_redirect');
        }
        // It ends short of the deadline: steps that were all played are a result, not a runner that ran out of time.
        await observed.drain(deadline - 250, sleep);
        active();
        network = finishNetwork(); finishNetwork = undefined;
    };
    let output; let sessionEnd; let rotatedCookies = [];
    try {
        let failure; let closeFailure;
        try { await Promise.race([execute(), expired, denied]); } catch (e) { failure = e; }
        finally {
            ended = true;
            clearTimer(timer);
            if (finishNetwork) { network = finishNetwork(); finishNetwork = undefined; }
            for (const remove of listeners) remove();
            if (context && traceStarted) await stopTrace(context, join(work, 'trace.zip'), log);
            // The storage the signed-in context ends with: the cell reads it only to mask what the app gave or rotated.
            if (context && signed) { try { sessionEnd = await sessionState(context); } catch { sessionEnd = undefined; } }
            try { if (context) await context.close(); } catch (e) { closeFailure ??= e; }
            try { if (browser) await browser.close(); } catch (e) { closeFailure ??= e; }
        }
        // A denial of the network policy is the round's refusal, never a partial result.
        networkGuard?.check();
        if (closeFailure) throw closeFailure;
        // Only a failure while the page was open has evidence worth keeping.
        if (failure && (failure instanceof JobError || !pageOpen)) throw failure;
        const files = shots.map((png, i) => [`screenshot-${i}.png`, png]);
        if (full) {
            const videos = await readdir(join(work, 'video')).catch(() => []);
            const webm = videos.find((f) => f.endsWith('.webm'));
            if (webm) files.push(['video.webm', await readFile(join(work, 'video', webm))]);
            for (const name of ['trace.zip', 'har.json']) {
                const data = await readFile(join(work, name)).catch(() => undefined);
                if (!data) continue;
                if (!signed && !hidden.length) { files.push([name, data]); continue; }
                // After a login the HAR keeps no session cookie or credential; one this cannot read is dropped.
                if (name === 'har.json') rotatedCookies = setCookieValuesOf(data);
                const kept = name === 'har.json' ? scrubHar(data, job.login, textHidden, localHidden) : null;
                if (kept) files.push([name, kept]);
            }
        }
        if (failure) {
            // The runner failed, not the job: what was captured so far is the evidence.
            const hard = /deadline/.test(String(failure?.message)) ? 'timeout' : 'error';
            consoleLines.push({ level: 'error', text: failureText(failure), at: now() });
            log('runner.partial', { err: String(failure?.message ?? failure).slice(0, 200), files: files.length });
            output = { result: mask({ t0Epoch, ...(sessionEnd ? { sessionEnd } : {}), ...(rotatedCookies.length ? { rotatedCookies } : {}), ...(full ? { videoStartMs } : {}), ...(browserVersion ? { browserVersion } : {}), failure: failureText(failure), steps: closeOutSteps(job, played, now(), hard), console: consoleLines, ...(network ?? { network: [], networkComplete: false, networkTruncated: false }) }), files };
        } else output = { result: mask({ t0Epoch, ...(sessionEnd ? { sessionEnd } : {}), ...(rotatedCookies.length ? { rotatedCookies } : {}), ...(full ? { videoStartMs } : {}), ...(browserVersion ? { browserVersion } : {}), steps, console: consoleLines, ...network }), files };
    } finally {
        try{await rm(work, { recursive: true, force: true });}
        finally{await networkGuard?.finish();}
    }
    networkGuard?.check();
    // Subresources the guard aborted without a denial: counts by outcome and resource type, never a URL. One log line per round.
    const subresources = networkGuard?.subresources() ?? {};
    if (Object.keys(subresources).length) { log('network.subresources', subresources); if (output) output.result.subresources = subresources; }
    return output;
}

async function stopTrace(context, path, log) {
    let timer;
    const bound = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), TRACE_STOP_MS); timer.unref?.(); });
    try {
        const r = await Promise.race([context.tracing.stop({ path }).then(() => 'ok'), bound]);
        if (r === 'timeout') log('trace.failed', { err: 'trace stop timed out' });
    } catch (e) { log('trace.failed', { err: String(e?.message ?? e).slice(0, 200) }); }
    finally { clearTimeout(timer); }
}
