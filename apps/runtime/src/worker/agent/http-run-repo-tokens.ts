import { RUN_REPO_TOKENS_PATH, RunRepoTokensResponseSchema, type RunRepoTokensResponse } from '@libs/runtime/run/run-repo-tokens';

import type { SecretOpener } from '../secrets/sealed-tokens';
import type { FetchLike } from './http-llm-gateway';
import { degrade } from '../../shared/observability/degrade';
import { answerFailure, failureName, postToProduct, unwrapProductBody } from './product-call';

/** Fresh sealed download tokens for a Run whose own expired while it waited, or why there are none. */
export type RunRepoTokensOutcome = ({ status: 'issued' } & RunRepoTokensResponse) | { status: 'unavailable'; message: string };

export interface RunRepoTokensRequestInput {
    runId: string;
    attempt: number;
    /** The Run's token for the product, sealed to its runId. */
    runToken: string;
}

export interface RunRepoTokensClient {
    /** Never throws: every failure is an `unavailable` outcome. */
    refresh(req: RunRepoTokensRequestInput): Promise<RunRepoTokensOutcome>;
}

/**
 * POST /internal/runtime/run-repo-tokens with the Run token
 * (libs/runtime/run/run-repo-tokens.ts says what the product answers). The
 * tokens come back sealed for the Run and stay sealed: the client only checks
 * that each opens for it, never keeps or returns one opened.
 */
export class HttpRunRepoTokensClient implements RunRepoTokensClient {
    private readonly url: string;

    constructor(
        baseUrl: string,
        private readonly opts: { secrets: SecretOpener; fetch?: FetchLike; timeoutMs?: number; connectRetryDelaysMs?: readonly number[]; sleep?: (ms: number) => Promise<void> },
    ) {
        this.url = `${baseUrl.replace(/\/+$/, '')}/${RUN_REPO_TOKENS_PATH}`;
    }

    async refresh(req: RunRepoTokensRequestInput): Promise<RunRepoTokensOutcome> {
        const unavailable = (message: string): RunRepoTokensOutcome => ({ status: 'unavailable', message });
        let token: string;
        try {
            token = this.opts.secrets.open(req.runToken, req.runId);
        } catch (e) {
            degrade('run_repo_tokens', e, { runId: req.runId });
            return unavailable('the run token does not open for this Run');
        }
        let answer: Awaited<ReturnType<typeof postToProduct>>;
        try {
            answer = await postToProduct(this.opts.fetch ?? (globalThis.fetch as unknown as FetchLike), this.url, token, { v: 1, scope: { runId: req.runId, attempt: req.attempt } }, {
                timeoutMs: this.opts.timeoutMs ?? 30_000,
                connectRetryDelaysMs: this.opts.connectRetryDelaysMs,
                sleep: this.opts.sleep,
            });
        } catch (e) {
            degrade('run_repo_tokens', e, { runId: req.runId });
            return unavailable(`the product did not answer (${failureName(e)})`);
        }
        if (answer.res.status === 409) return unavailable('the product says this Run has finished');
        if (!answer.res.ok) return unavailable(answerFailure('the run token refresh', answer.res.status, answer.body));
        const parsed = RunRepoTokensResponseSchema.safeParse(unwrapProductBody(answer.body));
        if (!parsed.success) return unavailable('the product answered something that is not a set of download tokens');
        for (const sealed of [parsed.data.repoToken, parsed.data.prRepoToken, ...(parsed.data.workspace ?? []).flatMap((m) => [m.sealedRepoToken, ...(m.sealedPrRepoToken ? [m.sealedPrRepoToken] : [])])]) {
            try {
                this.opts.secrets.open(sealed, req.runId);
            } catch (e) {
                degrade('run_repo_tokens', e, { runId: req.runId });
                return unavailable('the product answered tokens that do not open for this Run');
            }
        }
        return { status: 'issued', ...parsed.data };
    }
}
