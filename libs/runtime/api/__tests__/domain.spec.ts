import { RUNTIME_CONTROL_ROUTING_KEY } from '@libs/runtime/run';

import { DEFAULT_OUTPUT_TOKENS, decideBudget, planLlmCall, setupBudgetLimits, setupCeilingOf, startOfUtcDay, withOrgBudget } from '../domain/budget';
import { forkDayLimit } from '../domain/fork-policy';
import { loadRuntimeApiConfig } from '../infrastructure/runtime-api.config';
import {
    CELL_TOKEN_TTL_MS,
    CellTokenLedger,
    cellTokenState,
    generateCellRegistrationToken,
    hashCellRegistrationToken,
} from '@libs/runtime/contracts/cell-token';
import { InMemoryCellTokenStore } from '@libs/runtime/contracts/testing';
import { DEFAULT_EGRESS_DENYLIST, deniedBy, InvalidEgressHostError, normalizeEgressHost } from '../domain/egress';
import { evidenceKey, InvalidEvidenceKeyError, signEvidenceUrl, verifyEvidenceSignature } from '@libs/runtime/contracts/evidence';
import { InvalidRunTokenError, signRunToken, verifyRunToken } from '../domain/run-token';
import { RuntimeCommandName, runtimeCommandOutboxMessage } from '@libs/runtime/contracts/runtime-commands';
import { NOW, ORG, SECRET } from './fixtures';

const STEP = '6f1c2b0e-4d3a-4b5c-9d8e-7f6a5b4c3d2e';
const RUN = '0f1c2b0e-4d3a-4b5c-9d8e-7f6a5b4c3d2e';
const claims = { runId: RUN, attempt: 1, organizationId: ORG, teamId: 't', repositoryId: 'r', prNumber: 7, exp: NOW.getTime() / 1000 + 60 };

describe('Run token', () => {
    it('verifies what it signed and refuses tampering, expiry and weak secrets', () => {
        const token = signRunToken(claims, SECRET);
        expect(verifyRunToken(token, SECRET, NOW)).toEqual(claims);

        const [p, body, sig] = token.split('.');
        const forged = Buffer.from(JSON.stringify({ ...claims, organizationId: 'org-b' })).toString('base64url');
        expect(() => verifyRunToken(`${p}.${forged}.${sig}`, SECRET, NOW)).toThrow(InvalidRunTokenError);
        expect(() => verifyRunToken(`${p}.${body}.${sig}`, 'y'.repeat(48), NOW)).toThrow('signature');
        expect(() => verifyRunToken(token, SECRET, new Date(NOW.getTime() + 61_000))).toThrow('expired');
        expect(() => verifyRunToken('nope', SECRET, NOW)).toThrow('malformed');
        expect(() => signRunToken(claims, 'short')).toThrow('at least 32');
    });

    it('refuses a signed token whose claims are malformed (every claim is checked, not only a few)', () => {
        for (const bad of [{ attempt: 'one' }, { teamId: '' }, { maxTokens: -1 }, { extra: true }]) {
            const token = signRunToken({ ...claims, ...bad } as any, SECRET);
            expect(() => verifyRunToken(token, SECRET, NOW)).toThrow('malformed');
        }
    });
});

describe('Evidence URL', () => {
    it('builds the exact key on the server and refuses anything outside the closed sets', () => {
        expect(evidenceKey({ organizationId: ORG, runId: RUN, side: 'pr', stepId: STEP, type: 'har' })).toBe(`${ORG}/${RUN}/pr/${STEP}/har`);
        expect(() => evidenceKey({ organizationId: ORG, runId: RUN, side: 'pr', stepId: '../../other', type: 'har' })).toThrow(InvalidEvidenceKeyError);
        expect(() => evidenceKey({ organizationId: ORG, runId: RUN, side: 'vm', stepId: STEP, type: 'har' })).toThrow('invalid side');
        expect(() => evidenceKey({ organizationId: ORG, runId: RUN, side: 'pr', stepId: STEP, type: 'env' })).toThrow('invalid type');
    });

    it('signs for at most 5 minutes, as an attachment, and the evidence server can verify it', () => {
        const key = `${ORG}/${RUN}/pr/${STEP}/output`;
        const signed = signEvidenceUrl({ baseUrl: 'https://ev.example.test/', key, secret: SECRET, ttlSeconds: 3_600, now: NOW });
        expect(Date.parse(signed.expiresAt) - NOW.getTime()).toBe(300_000);
        const url = new URL(signed.url);
        expect(url.pathname).toBe(`/${key}`);
        // The URL carries exp and sig only: no parameter the server would have to trust.
        expect([...url.searchParams.keys()].sort()).toEqual(['exp', 'sig']);
        const exp = Number(url.searchParams.get('exp'));
        const sig = url.searchParams.get('sig')!;
        expect(verifyEvidenceSignature({ key, exp, sig, secret: SECRET, now: NOW })).toBe(true);
        expect(verifyEvidenceSignature({ key: `${ORG}/other/pr/${STEP}/output`, exp, sig, secret: SECRET, now: NOW })).toBe(false);
        expect(verifyEvidenceSignature({ key, exp, sig, secret: SECRET, now: new Date(NOW.getTime() + 301_000) })).toBe(false);
    });
});

describe('Cell registration token', () => {
    const setup = (now = NOW) => {
        const store = new InMemoryCellTokenStore();
        let t = now;
        const ledger = new CellTokenLedger(store, () => t);
        return { store, ledger, advance: (ms: number) => (t = new Date(t.getTime() + ms)) };
    };
    const issue = async (ledger: CellTokenLedger, topology: 'hybrid' | 'self_hosted' = 'hybrid') => {
        const { token, tokenHash } = generateCellRegistrationToken();
        await ledger.record({ tokenHash, organizationId: ORG, topology, expiresAt: new Date(NOW.getTime() + CELL_TOKEN_TTL_MS).toISOString(), issuedBy: 'u' });
        return token;
    };

    it('stores only the hash and redeems once', async () => {
        const { store, ledger } = setup();
        const token = await issue(ledger);
        expect([...store.records.keys()]).toEqual([hashCellRegistrationToken(token)]);
        expect(JSON.stringify([...store.records.values()])).not.toContain(token);
        expect(await ledger.redeem(token, 'hybrid')).toEqual({ ok: true, organizationId: ORG, topology: 'hybrid' });
        expect(await ledger.redeem(token, 'hybrid')).toEqual({ ok: false, reason: 'unknown_or_used' });
    });

    it('refuses after 15 minutes, on another topology, and malformed tokens; a failed attempt still burns it', async () => {
        const a = setup();
        const expired = await issue(a.ledger);
        a.advance(CELL_TOKEN_TTL_MS);
        expect(await a.ledger.redeem(expired, 'hybrid')).toEqual({ ok: false, reason: 'expired' });

        const b = setup();
        const token = await issue(b.ledger, 'self_hosted');
        expect(await b.ledger.redeem(token, 'hybrid')).toEqual({ ok: false, reason: 'topology_mismatch' });
        expect(await b.ledger.redeem(token, 'self_hosted')).toEqual({ ok: false, reason: 'unknown_or_used' });
        expect(await b.ledger.redeem('not-a-token', 'hybrid')).toEqual({ ok: false, reason: 'malformed' });
    });

    it("redeems with the token's topology when the cell names none", async () => {
        const { ledger } = setup();
        const token = await issue(ledger, 'self_hosted');
        expect(await ledger.redeem(token)).toEqual({ ok: true, organizationId: ORG, topology: 'self_hosted' });
    });

    it('a revoked token registers nothing; only its own org revokes it, and only while unused', async () => {
        const { ledger, store } = setup();
        const token = await issue(ledger);
        const id = hashCellRegistrationToken(token);
        expect(await ledger.revoke(id, 'other-org', 'u')).toBe(false);
        expect(await ledger.revoke(id, ORG, 'u')).toBe(true);
        expect(await ledger.revoke(id, ORG, 'u')).toBe(false);
        expect(await ledger.redeem(token)).toEqual({ ok: false, reason: 'unknown_or_used' });
        expect(cellTokenState(store.records.get(id)!, NOW)).toBe('revoked');

        const used = await issue(ledger);
        expect((await ledger.redeem(used)).ok).toBe(true);
        expect(await ledger.revoke(hashCellRegistrationToken(used), ORG, 'u')).toBe(false);
        expect(cellTokenState(store.records.get(hashCellRegistrationToken(used))!, NOW)).toBe('used');
    });
});

describe('Egress host', () => {
    it('normalizes a plain domain and refuses IPs, wildcards and bare names', () => {
        expect(normalizeEgressHost(' Registry.NPMJS.org. ')).toBe('registry.npmjs.org');
        for (const bad of ['10.0.0.1', '169.254.169.254', '[::1]', '*.example.com', 'localhost', 'http://x.com/a', '', 'a..b']) {
            expect(() => normalizeEgressHost(bad)).toThrow(InvalidEgressHostError);
        }
    });

    it('matches the Kodus denylist, wildcards included', () => {
        expect(deniedBy('api.openai.com', DEFAULT_EGRESS_DENYLIST)).toBe('api.openai.com');
        expect(deniedBy('my-bucket.s3.amazonaws.com', DEFAULT_EGRESS_DENYLIST)).toBe('*.s3.amazonaws.com');
        expect(deniedBy('my-bucket.s3.us-east-1.amazonaws.com', DEFAULT_EGRESS_DENYLIST)).toBeDefined();
        expect(deniedBy('abc.trycloudflare.com', DEFAULT_EGRESS_DENYLIST)).toBe('*.trycloudflare.com');
        expect(deniedBy('trycloudflare.com', DEFAULT_EGRESS_DENYLIST)).toBeUndefined();
        expect(deniedBy('registry.npmjs.org', DEFAULT_EGRESS_DENYLIST)).toBeUndefined();
        expect(deniedBy('sqs.us-east-1.amazonaws.com', DEFAULT_EGRESS_DENYLIST)).toBeUndefined();
    });

    it('denies the newer tunnels, request bins and LLM APIs too', () => {
        for (const host of ['abc.ngrok.app', 'x.ngrok-free.dev', 'webhook.site', 'evil.workers.dev', 'raw.githubusercontent.com', 'openrouter.ai', 'my.openai.azure.com', 'bedrock-runtime.us-east-1.amazonaws.com']) {
            expect([host, deniedBy(host, DEFAULT_EGRESS_DENYLIST)]).toEqual([host, expect.any(String)]);
        }
    });
});

describe('Budget', () => {
    const limits = { perRun: 100, perPullRequest: 250, perOrgPerDay: 1_000 };
    it('allows under every limit and names the scope that ran out', () => {
        expect(decideBudget({ run: 10, pullRequest: 10, orgToday: 10 }, limits)).toEqual({ allowed: true, remaining: 90 });
        expect(decideBudget({ run: 100, pullRequest: 100, orgToday: 100 }, limits)).toMatchObject({ allowed: false, exhausted: 'run' });
        expect(decideBudget({ run: 0, pullRequest: 250, orgToday: 0 }, limits)).toMatchObject({ allowed: false, exhausted: 'pull_request' });
        expect(decideBudget({ run: 0, pullRequest: 0, orgToday: 1_000 }, limits)).toMatchObject({ allowed: false, exhausted: 'org_day' });
        expect(decideBudget({ run: 40, pullRequest: 0, orgToday: 0 }, limits, 50)).toEqual({ allowed: true, remaining: 10 });
        expect(decideBudget({ run: 50, pullRequest: 0, orgToday: 0 }, limits, 500)).toEqual({ allowed: true, remaining: 50 });
        // A Run limit of 0 is no limit, as the setting's 0 is.
        expect(decideBudget({ run: 40, pullRequest: 0, orgToday: 0 }, { ...limits, perRun: 0 })).toEqual({ allowed: true, remaining: 250 });
        expect(startOfUtcDay(new Date('2026-10-29T23:59:00-03:00')).toISOString()).toBe('2026-10-30T00:00:00.000Z');
    });

    describe("the org's own daily budget (Settings)", () => {
        // A deployment that sets no org day (API_RUNTIME_LLM_MAX_TOKENS_PER_ORG_DAY unset).
        const open = { perRun: 200_000, perPullRequest: 600_000 };

        it('without a value and without a deployment default, the org has no day limit', () => {
            for (const none of [null, undefined, 0]) expect(withOrgBudget(open, none).perOrgPerDay).toBeUndefined();
            const spend = { run: 0, pullRequest: 0, orgToday: 1_000_000_000_000 };
            expect(decideBudget(spend, withOrgBudget(open, null))).toEqual({ allowed: true, remaining: 200_000 });
        });

        it('a value applies exactly, above or below 5,000,000, with no hidden maximum', () => {
            for (const value of [3_000_000, 25_000_000, 1_000_000_000_000]) {
                expect(withOrgBudget(open, value).perOrgPerDay).toBe(value);
                expect(withOrgBudget({ ...open, perOrgPerDay: 5_000_000 }, value).perOrgPerDay).toBe(value);
            }
            expect(decideBudget({ run: 0, pullRequest: 0, orgToday: 25_000_000 }, withOrgBudget(open, 25_000_000))).toEqual({ allowed: false, exhausted: 'org_day', spent: 25_000_000, limit: 25_000_000 });
        });

        it("an operator's explicit default applies to an org with an empty field", () => {
            expect(withOrgBudget({ ...open, perOrgPerDay: 8_000_000 }, null).perOrgPerDay).toBe(8_000_000);
        });

        it('reads the deployment default only when API_RUNTIME_LLM_MAX_TOKENS_PER_ORG_DAY is set; unset, blank or 0, none, and nothing is logged', () => {
            const logged = jest.fn();
            expect(loadRuntimeApiConfig({}, logged).llmBudget.perOrgPerDay).toBeUndefined();
            for (const none of ['', '   ', '0']) expect(loadRuntimeApiConfig({ API_RUNTIME_LLM_MAX_TOKENS_PER_ORG_DAY: none }, logged).llmBudget.perOrgPerDay).toBeUndefined();
            expect(loadRuntimeApiConfig({ API_RUNTIME_LLM_MAX_TOKENS_PER_ORG_DAY: '8000000' }, logged).llmBudget.perOrgPerDay).toBe(8_000_000);
            expect(logged).not.toHaveBeenCalled();
        });

        it('a malformed or negative API_RUNTIME_LLM_MAX_TOKENS_PER_ORG_DAY meant a limit: 5,000,000 applies, and one error names the variable', () => {
            for (const malformed of ['5,000,000', 'abc', '-1', '1.5']) {
                const logged = jest.fn();
                expect(loadRuntimeApiConfig({ API_RUNTIME_LLM_MAX_TOKENS_PER_ORG_DAY: malformed }, logged).llmBudget.perOrgPerDay).toBe(5_000_000);
                expect(logged).toHaveBeenCalledTimes(1);
                expect(logged).toHaveBeenCalledWith(
                    `API_RUNTIME_LLM_MAX_TOKENS_PER_ORG_DAY is not a whole number >= 0 (got ${JSON.stringify(malformed)}): 5000000 tokens per org per day apply to orgs with an empty budget. Set a whole number, or 0 or nothing for no limit.`,
                );
            }
            // Number('5e6') is a whole number: it is read as 5,000,000.
            expect(loadRuntimeApiConfig({ API_RUNTIME_LLM_MAX_TOKENS_PER_ORG_DAY: '5e6' }, jest.fn()).llmBudget.perOrgPerDay).toBe(5_000_000);
        });

        it('gives forks no limit of their own when the org has no day limit; an explicit fork setting still holds', () => {
            expect(forkDayLimit(withOrgBudget(open, null))).toBeUndefined();
            expect(forkDayLimit(withOrgBudget({ ...open, perForkPerDay: 2_000_000 }, null))).toBe(2_000_000);
            // With a day, a quarter of it, and a fork setting never above it.
            expect(forkDayLimit(withOrgBudget(open, 25_000_000))).toBe(6_250_000);
            expect(forkDayLimit(withOrgBudget({ ...open, perForkPerDay: 2_000_000 }, 1_000_000))).toBe(1_000_000);
        });

        it('an org day of 0 or below counts as none for the forks, never a zero share', () => {
            expect(forkDayLimit({ perOrgPerDay: 0 })).toBeUndefined();
            expect(forkDayLimit({ perOrgPerDay: -5, perForkPerDay: 2_000_000 })).toBe(2_000_000);
        });

        it("a fork refusal names the forks' day, not the organization's", () => {
            const spend = { run: 0, pullRequest: 0, orgToday: 1_250_000, forkToday: 1_250_000 };
            expect(decideBudget(spend, withOrgBudget(open, 5_000_000))).toEqual({ allowed: false, exhausted: 'fork_day', spent: 1_250_000, limit: 1_250_000 });
        });

        // Behavior: nobody set a limit, so nothing a Run spent refuses its next call.
        it('refuses nothing when no limit is set, for a Run of the org or of a fork', () => {
            const none = loadRuntimeApiConfig({}).llmBudget;
            const spend = { run: 9_000_000, pullRequest: 90_000_000, orgToday: 900_000_000, forkToday: 900_000_000 };
            expect(decideBudget(spend, none)).toEqual({ allowed: true, remaining: Number.MAX_SAFE_INTEGER });
            expect(planLlmCall(spend, none, { inputTokens: 100_000 })).toMatchObject({ allowed: true, maxOutputTokens: DEFAULT_OUTPUT_TOKENS });
        });
    });

    it("a blank limit per Run leaves the operator's other one in force", () => {
        const perRun = (own: string | undefined) => loadRuntimeApiConfig({ API_RUNTIME_LLM_MAX_TOKENS_PER_RUN: own, API_RUNTIME_MAX_TOKENS_PER_RUN: '300000' }).llmBudget.perRun;
        expect([undefined, '', '  '].map(perRun)).toEqual([300_000, 300_000, 300_000]);
        expect(perRun('200000')).toBe(200_000);
        expect(perRun('0')).toBeUndefined();
    });

    it('gives a setup no ceiling of its own unless an operator sets one, above a Run ceiling, and no per-PR limit', () => {
        const open = loadRuntimeApiConfig({}).llmBudget;
        expect(setupBudgetLimits(withOrgBudget(open, 3_000_000))).toEqual({ perOrgPerDay: 3_000_000 });
        expect(setupCeilingOf(open)).toEqual({});
        // A Run's 200k cut the recipe author off mid-read (demo-calcom, 11/11): a setup reads far more of a repository.
        const cfg = loadRuntimeApiConfig({ API_RUNTIME_LLM_MAX_TOKENS_PER_SETUP: '1600000' });
        const setup = setupBudgetLimits(withOrgBudget(cfg.llmBudget, 3_000_000));
        expect(setup).toEqual({ perSetup: 1_600_000, perRun: 1_600_000, perOrgPerDay: 3_000_000 });
        expect(setupCeilingOf(cfg.llmBudget)).toEqual({ maxTokens: 1_600_000 });
        expect(setupCeilingOf(undefined)).toEqual({});
        expect(decideBudget({ run: 210_000, pullRequest: 0, orgToday: 0 }, setup)).toEqual({ allowed: true, remaining: 1_390_000 });
        // An operator can still lower it, and without the knob a setup keeps the Run's ceiling.
        expect(setupBudgetLimits(loadRuntimeApiConfig({ API_RUNTIME_LLM_MAX_TOKENS_PER_SETUP: '250000' }).llmBudget).perRun).toBe(250_000);
        expect(setupBudgetLimits(limits).perRun).toBe(100);
    });
});

describe("The worker's exercised-lines threshold, as the API shows it", () => {
    it('reads the same variable as the worker, 50 when unset, and the default for a value outside 0 to 100', () => {
        expect(loadRuntimeApiConfig({}).exercisedLinesThresholdPercent).toBe(50);
        expect(loadRuntimeApiConfig({ API_RUNTIME_EXERCISED_LINES_THRESHOLD_PERCENT: '0' }).exercisedLinesThresholdPercent).toBe(0);
        expect(loadRuntimeApiConfig({ API_RUNTIME_EXERCISED_LINES_THRESHOLD_PERCENT: '80' }).exercisedLinesThresholdPercent).toBe(80);
        for (const bad of ['101', '-1', 'half', '12.5']) {
            expect(loadRuntimeApiConfig({ API_RUNTIME_EXERCISED_LINES_THRESHOLD_PERCENT: bad }).exercisedLinesThresholdPercent).toBe(50);
        }
    });
});

describe('Runtime commands', () => {
    it('builds an outbox row without a job on the control queue and validates the payload', () => {
        const row = runtimeCommandOutboxMessage(
            RuntimeCommandName.StopRequested,
            { scope: 'org', organizationId: ORG, requestedBy: { userId: 'u' }, requestedAt: NOW.toISOString(), correlationId: 'c' },
            'c',
        );
        expect(row.jobId).toBeUndefined();
        // A stop never waits behind a backlog of Run requests.
        expect(row.routingKey).toBe(RUNTIME_CONTROL_ROUTING_KEY);
        expect((row.payload as any).event_name).toBe('runtime.stop.requested');
        expect((row.payload as any).payload.organizationId).toBe(ORG);
        expect(() =>
            runtimeCommandOutboxMessage(RuntimeCommandName.StopRequested, { scope: 'everything' } as any, 'c'),
        ).toThrow();
    });
});
