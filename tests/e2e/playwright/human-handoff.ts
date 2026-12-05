import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { http } from '../lib/http.js';
import {
    login,
    registerIntegration,
    registerRepo,
    finishOnboarding,
} from '../lib/onboarding.js';
import { GitHubProvider } from '../providers/github.js';
import type { OpenedPR, TargetContext } from '../lib/types.js';

const fixture = 'kodus-e2e/tiny-url-cloud';
const web = process.env.CLOUD_WEB_BASE_URL!.replace(/\/$/, '');
const run = process.env.GITHUB_RUN_ID!;
const email = process.env.CLOUD_TENANT_PAID_EMAIL!;
assert.match(web, /^https:\/\/[a-z0-9.-]+\.sslip\.io$/);
assert.match(run, /^\d+$/);
assert.equal(email, `preview-risk-${run}@kodus.io`);
assert.equal(process.env.GH_TEST_REPO_CLOUD, fixture);
const password = process.env.CLOUD_TENANT_PAID_PASSWORD!;
const target: TargetContext = {
    target: 'cloud',
    webBaseUrl: web,
    apiBaseUrl: web + '/api/proxy/api',
};
const api = 'https://api.github.com/repos/' + fixture;
const provider = new GitHubProvider({ target: 'cloud', repoOverride: fixture });
const headers = {
    Authorization: 'Bearer ' + process.env.GH_TEST_TOKEN,
    Accept: 'application/vnd.github+json',
};
const out = 'evidence/human-handoff';
const label = 'kody-ready-qa-' + run;
const file = 'src/qa-human-handoff.ts';
const clean = 'export const daysPerWeek = 7;\n';
const prs: OpenedPR[] = [];
const observations: object[] = [];
mkdirSync(out, { recursive: true });
async function read<T>(path: string) {
    const response = await fetch(api + path, { headers });
    assert.ok(response.ok, `GitHub ${path} HTTP ${response.status}`);
    return response.json() as Promise<T>;
}
async function graphql<T>(
    query: string,
    variables: Record<string, unknown>,
): Promise<T> {
    const response = await fetch('https://api.github.com/graphql', {
        method: 'POST',
        headers,
        body: JSON.stringify({ query, variables }),
    });
    const result = (await response.json()) as { data: T; errors?: unknown[] };
    assert.ok(
        response.ok && !result.errors?.length,
        'QA fixture review thread operation failed',
    );
    return result.data;
}
function record(name: string, value: object) {
    observations.push({ name, time: new Date().toISOString(), ...value });
    writeFileSync(
        out + '/observations.json',
        JSON.stringify({ web, run, observations }, null, 2),
    );
    console.log(name, JSON.stringify(value));
}
async function observe(pr: OpenedPR) {
    const pull = await read<{
        head: { sha: string };
        labels: { name: string }[];
    }>('/pulls/' + pr.number);
    const sha = pull.head.sha;
    const [reviews, comments] = await Promise.all([
        read<{ state: string; commit_id: string }[]>(
            `/pulls/${pr.number}/reviews`,
        ),
        read<{ commit_id: string; path: string }[]>(
            `/pulls/${pr.number}/comments`,
        ),
    ]);
    return {
        url: pr.url,
        sha,
        labels: pull.labels.map((x) => x.name) as string[],
        approvals: reviews.filter(
            (r) => r.state === 'APPROVED' && r.commit_id === sha,
        ).length,
        findings: comments.filter((c) => c.commit_id === sha && c.path === file)
            .length,
    };
}
async function wait(
    pr: OpenedPR,
    name: string,
    accept: (state: Awaited<ReturnType<typeof observe>>) => boolean,
    timeout = 480000,
) {
    const until = Date.now() + timeout;
    do {
        const state = await observe(pr);
        if (accept(state)) {
            record(name, state);
            return state;
        }
        if (Date.now() >= until) {
            record(name + '-timeout', { ...state, execution: execution(pr) });
            throw Error(name + ' not observed');
        }
        await delay(5000);
    } while (true);
}
const session = await login(target, { email, password });
const repo = await provider.repoRef();
assert.equal(repo.full_name, fixture);
const hooksBefore = await provider.listWebhooks();
const hookHost = 'webhooks.' + new URL(web).hostname;
assert.ok(
    !hooksBefore.some((h) => new URL(h.url).hostname === hookHost),
    'A different tenant already connected this fixture to the preview',
);
const labelPreflight = await fetch(api + '/labels/' + label, { headers });
assert.equal(labelPreflight.status, 404, 'QA label must be unique');
const executionEvidenceProjection = `json_build_object('id',uuid,'status',status,'humanReview',json_build_object('headSha',"dataExecution"#>>'{humanReview,headSha}','automaticApprovalDisabled',"dataExecution"#>>'{humanReview,reason}'='Automatic approval is disabled.'),'hasError',"errorMessage" IS NOT NULL)`;
function readExecutionEvidence(query: string) {
    const [bin, entry] = (process.env.RUNO ?? '').split(' ');
    assert.equal(bin, 'bun');
    assert.ok(entry && process.env.HEAD_REF);
    const encoded = Buffer.from(query).toString('base64');
    const cmd = `echo ${encoded} | base64 -d | docker exec -i db_postgres sh -c 'PGPASSWORD=$POSTGRES_PASSWORD psql -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'`;
    const output = execFileSync(
        bin,
        [
            entry,
            'exec',
            '--branch',
            process.env.HEAD_REF,
            '--profile',
            'cloud',
            '--',
            cmd,
        ],
        { encoding: 'utf8', timeout: 45000 },
    );
    const line = output.split('\n').find((line) => line.startsWith('{'));
    return line ? JSON.parse(line) : null;
}
function execution(pr: OpenedPR) {
    assert.match(session.organizationId, /^[0-9a-f-]{36}$/);
    assert.match(String(repo.id), /^\d+$/);
    assert.ok(Number.isSafeInteger(pr.number));
    return readExecutionEvidence(
        `SELECT ${executionEvidenceProjection} FROM automation_execution WHERE "dataExecution"#>>'{organizationAndTeamData,organizationId}'='${session.organizationId}' AND "repositoryId"='${repo.id}' AND "pullRequestNumber"=${pr.number} ORDER BY "createdAt" DESC LIMIT 1`,
    );
}
const canaryEvidence = readExecutionEvidence(
    `SELECT ${executionEvidenceProjection} FROM (SELECT 'fixture' AS uuid, 'error' AS status, '{"humanReview":{"reason":"qa-canary-private-prose","headSha":null}}'::jsonb AS "dataExecution", 'qa-canary-private-error' AS "errorMessage") fixture`,
);
assert.deepEqual(canaryEvidence, {
    id: 'fixture',
    status: 'error',
    humanReview: { headSha: null, automaticApprovalDisabled: false },
    hasError: true,
});
const open = async (suffix: string) => {
    const pr = await provider.openPR({
        branch: `e2e/handoff-${run}-${suffix}`,
        baseBranch: 'main',
        title: '[QA] Human review handoff ' + suffix,
        body: 'Disposable validation on the isolated Runo cloud preview.',
        fixtureFiles: { [file]: clean },
    });
    prs.push(pr);
    record('opened', { url: pr.url, branch: pr.branch });
    return pr;
};
const modelId = 'handoff-qa-' + run;
const orgApi = target.apiBaseUrl + '/organization-parameters';
const orgHeaders = {
    'Authorization': 'Bearer ' + session.accessToken,
    'Content-Type': 'application/json',
};
let configuredModel = false;
async function configureReviewModel() {
    const status = await http<{ data: { byok: { configured: boolean } } }>(
        orgApi + '/llm-config/status',
        {
            headers: orgHeaders,
        },
    );
    assert.equal(status.status, 200, 'QA model status HTTP ' + status.status);
    const before = status.body;
    assert.equal(
        before.data.byok.configured,
        false,
        'Use a fresh QA tenant without saved credentials',
    );
    type Probe = { ok?: boolean; code?: string; httpStatus?: number };
    const choice = {
        provider: process.env.E2E_LLM_PROVIDER,
        model: process.env.E2E_LLM_MODEL,
        baseURL: process.env.E2E_LLM_BASE_URL,
        apiKey: process.env.E2E_LLM_API_KEY,
    };
    assert.equal(choice.provider, 'openai_compatible');
    assert.equal(choice.baseURL, 'https://litellm.kodus.io/v1');
    assert.ok(
        choice.model && choice.apiKey && choice.apiKey !== 'preview-disabled',
        'Missing E2E model binding',
    );
    const probe = await http<Probe & { data?: Probe }>(orgApi + '/test-byok', {
        method: 'POST',
        headers: orgHeaders,
        body: choice,
        timeoutMs: 45000,
    });
    const result = probe.body.data ?? probe.body;
    record('qa-model-probe', {
        model: choice.model,
        status: probe.status,
        usable: result.ok === true,
        code: result.code,
        upstreamStatus: result.httpStatus,
    });
    assert.ok(
        probe.status < 300 && result.ok,
        'Designated E2E model probe failed',
    );
    const configValue = {
        version: 2,
        credentials: [
            {
                id: modelId,
                provider: choice.provider,
                apiKey: choice.apiKey,
                settings: choice.baseURL ? { baseURL: choice.baseURL } : {},
            },
        ],
        models: [{ id: modelId, credentialId: modelId, model: choice.model }],
        routing: {
            mode: 'manual',
            defaultModelId: modelId,
            taskOverrides: {},
        },
    };
    const response = await http(orgApi + '/create-or-update', {
        method: 'POST',
        headers: orgHeaders,
        body: { key: 'byok_config', configValue },
    });
    assert.ok(
        response.status >= 200 && response.status < 300,
        'Isolated model setup HTTP ' + response.status,
    );
    configuredModel = true;
}
const browser = await chromium.launch();
try {
    await registerIntegration(target, provider, session);
    const selected = await registerRepo(target, provider, session);
    assert.equal(String(selected.id), String(repo.id));
    assert.ok(
        (await provider.listWebhooks()).some(
            (h) => new URL(h.url).hostname === hookHost && h.active,
        ),
        'Active webhook for this preview required',
    );
    await configureReviewModel();
    await finishOnboarding(target, session, selected);
    const seat = await fetch(web + '/api/proxy/billing/assign-license', {
        method: 'POST',
        headers: {
            'Authorization': 'Bearer ' + session.accessToken,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            organizationId: session.organizationId,
            teamId: session.teamId,
            users: [
                {
                    gitId: await provider.currentUserId(),
                    gitTool: provider.licenseGitTool(),
                    licenseStatus: 'active',
                },
            ],
            userName: 'Handoff QA',
        }),
    });
    assert.ok(seat.ok, 'QA seat assignment failed: ' + seat.status);
    const page = await browser.newPage({
        viewport: { width: 1440, height: 1000 },
    });
    const csrf = await (await page.request.get(web + '/api/auth/csrf')).json();
    await page.request.post(web + '/api/auth/callback/credentials', {
        form: {
            csrfToken: csrf.csrfToken,
            email,
            password,
            json: 'true',
            redirect: 'false',
        },
        maxRedirects: 0,
    });
    await page.goto(web + '/settings/code-review/global/approval');
    const checkbox = page.getByRole('checkbox', { name: 'Add a GitHub label' });
    await checkbox.waitFor();
    const setLabelEnabled = async (enabled: boolean) => {
        // The preview can serve the server-rendered checkbox before React binds it.
        const deadline = Date.now() + 30000;
        while (
            !(await checkbox.evaluate((node) =>
                Object.keys(node).some((key) =>
                    key.startsWith('__reactProps$'),
                ),
            ))
        ) {
            assert.ok(
                Date.now() < deadline,
                'Approval checkbox did not hydrate',
            );
            await delay(100);
        }
        await checkbox.setChecked(enabled);
        assert.equal(await checkbox.isChecked(), enabled);
    };
    const auto = page
        .locator('[data-field-name="pullRequestApprovalActive"] [role=switch]')
        .first();
    const save = async () => {
        const [response] = await Promise.all([
            page.waitForResponse(
                (r) =>
                    r.request().method() === 'POST' &&
                    r.url().includes('create-or-update-code-review'),
            ),
            page
                .getByRole('button', { name: 'Save settings', exact: true })
                .click(),
        ]);
        assert.ok(response.ok(), 'Save failed: ' + response.status());
        await page
            .getByText('Settings saved', { exact: true })
            .last()
            .waitFor();
        await page.reload();
        await checkbox.waitFor();
    };
    await page.screenshot({
        path: out + '/approval-before.png',
        fullPage: true,
    });
    assert.equal(await checkbox.isChecked(), false);
    if (await auto.isChecked()) await auto.click();
    await setLabelEnabled(true);
    await page.screenshot({
        path: out + '/approval-checked.png',
        fullPage: true,
    });
    const input = page.locator('input[name="humanReviewLabelName.value"]');
    await input.fill(label);
    await save();
    assert.ok(await checkbox.isChecked());
    assert.equal(await input.inputValue(), label);
    assert.equal(await auto.isChecked(), false);
    await page.screenshot({
        path: out + '/approval-saved.png',
        fullPage: true,
    });
    record('settings-saved-and-reloaded', {
        preview: web,
        repository: repo.full_name,
    });
    const pr = await open('lifecycle');
    const ready = (s: Awaited<ReturnType<typeof observe>>) =>
        s.labels.includes(label) && s.approvals === 0;
    const initial = await wait(pr, 'current-clean-head-ready', ready);
    const initialExecution = execution(pr);
    record('human-required-reason', {
        url: pr.url,
        execution: initialExecution,
    });
    assert.equal(initialExecution?.humanReview?.headSha, initial.sha);
    assert.equal(initialExecution.humanReview.automaticApprovalDisabled, true);
    assert.match(initialExecution.id, /^[a-f0-9-]{36}$/);
    const timeline = readExecutionEvidence(
        `SELECT json_build_object('shown',EXISTS(SELECT 1 FROM code_review_execution WHERE automation_execution_id='${initialExecution.id}' AND stage_name='Kody Review Finished' AND message='Kody review passed · Human approval required. Automatic approval is disabled.'))`,
    );
    record('timeline-reason', { shown: timeline?.shown === true });
    assert.equal(timeline?.shown, true);
    const checksResponse = await fetch(
        api + '/commits/' + initial.sha + '/check-runs',
        { headers },
    );
    record('github-check-access', { status: checksResponse.status });
    assert.ok(
        checksResponse.ok || checksResponse.status === 403,
        'Unexpected check listing response',
    );
    const checks = checksResponse.ok
        ? ((await checksResponse.json()) as {
              check_runs: {
                  name: string;
                  output: { title?: string; summary?: string };
              }[];
          })
        : undefined;
    const published = checks?.check_runs.find(
        (check) => check.name === 'Kody Code Review',
    );
    if (published) {
        assert.equal(
            published.output.title,
            'Kody review passed · Human approval required',
        );
        assert.match(
            published.output.summary ?? '',
            /automatic approval is disabled/i,
        );
    }
    record('published-reason', {
        timeline: timeline.shown,
        githubCheckPublished: !!published,
    });
    const labelEvents = async () =>
        (
            await read<{ event: string; label?: { name: string } }[]>(
                '/issues/' + pr.number + '/timeline?per_page=100',
            )
        ).filter(
            (event) =>
                ['labeled', 'unlabeled'].includes(event.event) &&
                event.label?.name === label,
        ).length;
    const beforeNoChange = await labelEvents();
    const { node_id } = await read<{ node_id: string }>('/pulls/' + pr.number);
    await graphql(
        'mutation($id:ID!){convertPullRequestToDraft(input:{pullRequestId:$id}){pullRequest{isDraft}}}',
        { id: node_id },
    );
    await graphql(
        'mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{isDraft}}}',
        { id: node_id },
    );
    await wait(pr, 'unchanged-head-skip', (state) => {
        assert.equal(state.sha, initial.sha);
        assert.ok(state.labels.includes(label));
        const latest = execution(pr);
        return (
            latest?.id !== initialExecution.id && latest?.status === 'skipped'
        );
    });
    assert.equal(
        await labelEvents(),
        beforeNoChange,
        'Unchanged-head review must not publish a second label event',
    );
    record('unchanged-head-label-event-count', { count: beforeNoChange });
    await provider.pushFollowupCommit(
        pr,
        { [file]: clean + 'export const minutesPerHour = 60;\n' },
        'Start a clean review that will be superseded',
    );
    const intermediate = await wait(
        pr,
        'new-head-invalidated-before-review',
        (s) =>
            s.sha !== initial.sha && !s.labels.includes(label) && !s.approvals,
        120000,
    );
    let inFlight = execution(pr);
    const deadline = Date.now() + 90000;
    while (
        inFlight?.id === initialExecution.id ||
        inFlight?.status !== 'in_progress'
    ) {
        if (Date.now() > deadline) break;
        await delay(2000);
        inFlight = execution(pr);
    }
    assert.notEqual(inFlight?.id, initialExecution.id);
    assert.equal(
        inFlight?.status,
        'in_progress',
        'Observe an actual review in flight before superseding it',
    );
    record('superseding-review', {
        sha: intermediate.sha,
        execution: inFlight,
    });

    await provider.pushFollowupCommit(
        pr,
        {
            [file]: 'export function average(values: number[]) {\n  return values.reduce((a, b) => a + b, 0) / 0;\n}\n',
        },
        'Introduce a deterministic arithmetic defect',
    );
    await wait(
        pr,
        'new-head-label-removed',
        (s) =>
            s.sha !== intermediate.sha &&
            s.sha !== initial.sha &&
            !s.labels.includes(label) &&
            !s.approvals,
        120000,
    );
    // A synchronize event that arrives during an active review can be skipped.
    // Once that older review finishes, ask for the real review of the defect.
    await wait(pr, 'superseded-run-settled', (state) => {
        assert.ok(!state.labels.includes(label) && !state.approvals);
        const latest = execution(pr);
        return (
            !!latest &&
            (latest.id !== inFlight.id || latest.status !== 'in_progress')
        );
    });
    if (!(await observe(pr)).findings)
        await provider.triggerReviewOnExistingPR(pr.number);
    const defect = await wait(pr, 'current-head-finding', (s) => {
        assert.ok(
            !s.labels.includes(label),
            'A superseded clean review restored the label on a head with a defect',
        );
        return s.findings > 0 && !s.approvals;
    });
    await wait(
        pr,
        'finding-review-completed',
        () => execution(pr)?.status === 'success',
    );
    const findingExecution = execution(pr);
    await provider.pushFollowupCommit(
        pr,
        { [file]: clean + 'export const hoursPerDay = 24;\n' },
        'Remove the arithmetic defect',
    );
    await wait(pr, 'corrected-head-reviewed', (state) => {
        if (state.sha === defect.sha) return false;
        const latest = execution(pr);
        return (
            latest?.status === 'success' && latest.id !== findingExecution?.id
        );
    });
    const cleanExecutionId = execution(pr)?.id;
    assert.ok(cleanExecutionId);
    // A fixed line can still have an unresolved GitHub review thread.
    // Resolve only the outdated finding from this run's intentionally faulty commit.
    const threads = await graphql<{
        repository: {
            pullRequest: {
                reviewThreads: {
                    nodes: {
                        id: string;
                        isResolved: boolean;
                        isOutdated: boolean;
                        comments: {
                            nodes: {
                                path: string;
                                originalCommit: { oid: string };
                            }[];
                        };
                    }[];
                };
            };
        };
    }>(
        'query($number:Int!){repository(owner:"kodus-e2e",name:"tiny-url-cloud"){pullRequest(number:$number){reviewThreads(first:50){nodes{id isResolved isOutdated comments(first:1){nodes{path originalCommit{oid}}}}}}}}',
        { number: pr.number },
    );
    for (const thread of threads.repository.pullRequest.reviewThreads.nodes) {
        const root = thread.comments.nodes[0];
        if (
            !thread.isResolved &&
            thread.isOutdated &&
            root?.path === file &&
            root.originalCommit.oid === defect.sha
        ) {
            await graphql(
                'mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}',
                { id: thread.id },
            );
        }
    }
    await wait(pr, 'clean-rereview-restored', ready);
    assert.equal(
        execution(pr)?.id,
        cleanExecutionId,
        'Resolving the finding must restore readiness on the existing clean review',
    );
    await setLabelEnabled(false);
    await save();
    assert.equal(await checkbox.isChecked(), false);
    await page.screenshot({
        path: out + '/approval-disabled.png',
        fullPage: true,
    });
    await wait(
        pr,
        'disabled-label-removed',
        (s) => !s.labels.includes(label) && !s.approvals,
    );
    const preserved = execution(pr);
    record('disabled-state', { url: pr.url, execution: preserved });
    assert.equal(preserved?.humanReview?.headSha, (await observe(pr)).sha);
    // Exercise manual dismissal after verifying the disabled-setting cleanup.
    await setLabelEnabled(true);
    await save();
    await wait(pr, 'reenabled-label', ready);
    const manualRemoval = await fetch(
        api + '/issues/' + pr.number + '/labels/' + encodeURIComponent(label),
        { method: 'DELETE', headers },
    );
    assert.ok(manualRemoval.ok, 'QA author could not remove the managed label');
    assert.match(cleanExecutionId, /^[a-f0-9-]{36}$/);
    await wait(pr, 'manual-dismissal-reconciled', (state) => {
        if (state.labels.includes(label) || state.approvals) return false;
        const row = readExecutionEvidence(
            `SELECT json_build_object('dismissed',dismissed->>'execution'='${cleanExecutionId}' AND managed IS NULL) FROM kodus_workflow.human_review_labels WHERE target#>>'{organizationAndTeamData,organizationId}'='${session.organizationId}' AND target#>>'{repository,id}'='${repo.id}' AND target->>'prNumber'='${pr.number}'`,
        );
        return row?.dismissed === true;
    });
    assert.equal(execution(pr)?.humanReview?.headSha, (await observe(pr)).sha);
    await setLabelEnabled(false);
    await auto.setChecked(true);
    assert.equal(await auto.isChecked(), true);
    await save();
    const autoPr = await open('automatic');
    await wait(
        autoPr,
        'formal-approval',
        (s) => s.approvals > 0 && !s.labels.includes(label),
    );
    const tracking = () =>
        readExecutionEvidence(
            `SELECT json_build_object('tracked', EXISTS(SELECT 1 FROM kodus_workflow.human_review_labels WHERE target#>>'{organizationAndTeamData,organizationId}'='${session.organizationId}' AND target#>>'{repository,id}'='${repo.id}' AND target->>'prNumber'='${pr.number}'))`,
        )?.tracked;
    await setLabelEnabled(false);
    await auto.setChecked(false);
    await save();
    const setPrState = async (state: 'closed' | 'open') => {
        const response = await fetch(api + '/pulls/' + pr.number, {
            headers,
            method: 'PATCH',
            body: JSON.stringify({ state }),
        });
        assert.ok(
            response.ok,
            'Fixture PR state update HTTP ' + response.status,
        );
    };
    assert.equal(tracking(), true);
    await setPrState('closed');
    await wait(
        pr,
        'closed-label-off-tracking-retired',
        () => tracking() === false,
    );
    await setPrState('open');
    await wait(
        pr,
        'reopened-label-off-tracking-restored',
        (state) => tracking() === true && !state.labels.includes(label),
    );
} catch {
    record('stopped', { failed: true });
    throw new Error(
        'Human handoff validation failed; see the recorded fixture observations.',
    );
} finally {
    await browser.close();
    for (const pr of prs) await provider.closePR(pr);
    for (const hook of await provider.listWebhooks()) {
        if (
            new URL(hook.url).hostname === hookHost &&
            !hooksBefore.some((h) => h.id === hook.id)
        )
            await provider.deleteWebhook(hook.id);
    }
    const removed = await fetch(api + '/labels/' + label, {
        headers,
        method: 'DELETE',
    });
    assert.ok(removed.ok || removed.status === 404, 'QA label cleanup failed');
    if (configuredModel) {
        const removedModel = await http(
            orgApi + '/delete-byok-config?modelId=' + modelId,
            { method: 'DELETE', headers: orgHeaders },
        );
        assert.ok(
            removedModel.status >= 200 && removedModel.status < 300,
            'Isolated QA provider cleanup HTTP ' + removedModel.status,
        );
    }
    const disconnect = await http(
        target.apiBaseUrl +
            '/code-management/delete-integration?teamId=' +
            encodeURIComponent(session.teamId),
        { method: 'DELETE', headers: orgHeaders },
    );
    assert.ok(
        disconnect.status >= 200 && disconnect.status < 300,
        'Isolated QA integration cleanup HTTP ' + disconnect.status,
    );
}
