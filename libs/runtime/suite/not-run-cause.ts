// Why a Run's suite specs never ran, as a code the engine derives from the hub's refusal ("PR image unavailable: <reason>").
// The reason is free text, some of it supplied by the cell: only the code and its fixed phrase reach a check.

export const NOT_RUN_CAUSES = ['builder_ended', 'wait_timeout', 'cell_closing', 'push_infra', 'no_pr_image', 'nothing_built', 'secret_in_image', 'push_failed', 'spec_timeout', 'shard_timeout', 'environment_down', 'unknown'] as const;
export type NotRunCause = (typeof NOT_RUN_CAUSES)[number];

/** What a check says, never the cell's text. */
export const NOT_RUN_CAUSE_PHRASE: Record<NotRunCause, string> = {
    builder_ended: 'the PR image build ended before it finished',
    wait_timeout: 'the PR image was not ready in time',
    cell_closing: 'the PR image build was interrupted',
    push_infra: 'the PR image could not be pushed to the registry',
    no_pr_image: 'the PR image was never built',
    nothing_built: 'the PR build produced no image',
    secret_in_image: 'the PR image was held back by the secret scan',
    push_failed: 'the PR image push failed',
    spec_timeout: 'a spec ran past its time cap and was stopped',
    shard_timeout: 'the shard hit its time cap before it reached them',
    environment_down: 'most specs failed because a local service did not answer, so the rest were not run',
    unknown: 'the PR image was unavailable',
};

/**
 * The causes that are the platform's, never the PR's: a builder whose claim ended, a wait that ran out, a cell that closed,
 * a push the registry or the network lost (cell classes token_expired, canceled, timeout, network, registry 429 and 5xx,
 * prstore.go pushErrClass). Everything else (no image, a scan, a digest or a 4xx the PR may have caused, an unknown reason)
 * can be the PR's, so it keeps the org's conclusion.
 */
// spec_timeout is not here: a spec that hangs may be the PR's own (a loop, a lock), so it keeps the org's conclusion.
// environment_down is not here: a PR that crashes its own services looks the same as a cold environment.
// cell_closing is not here: a PR that crashes its cell looks the same as a cell shutting down.
const PLATFORM: ReadonlySet<NotRunCause> = new Set(['builder_ended', 'wait_timeout', 'push_infra']);
export const isPlatformNotRunCause = (c: NotRunCause | undefined): boolean => !!c && PLATFORM.has(c);

const DIRECT: ReadonlySet<string> = new Set(['spec_timeout', 'builder_ended', 'wait_timeout', 'cell_closing', 'no_pr_image', 'nothing_built', 'secret_in_image']);
const INFRA_PUSH = /^push_failed: (token_expired|canceled|timeout|network|registry_429|registry_5\d\d)(:|$)/;

/** The code of a hub refusal's cause (the text after "PR image unavailable: "). Unknown text is `unknown`. */
export function notRunCauseOf(message: string | undefined): NotRunCause | undefined {
    if (message === undefined) return undefined;
    const cause = message.replace(/^PR image unavailable: /, '').trim();
    if (DIRECT.has(cause)) return cause as NotRunCause;
    if (INFRA_PUSH.test(cause)) return 'push_infra';
    if (cause.startsWith('push_failed')) return 'push_failed';
    return 'unknown';
}
