/**
 * What removing Kodus from a Git provider did, per installation or per
 * repository hook:
 *   removed          deleted now
 *   already_absent   nothing of ours was there (or it was gone, 404)
 *   kept_shared      left in place: another connection, of any
 *                    organization, still uses the same installation or hook
 *   auth_revoked     our access is gone (401/403); the customer removes it
 *   transient_error  anything else; worth retrying
 */
export type WebhookCleanupOutcome =
    | 'removed'
    | 'already_absent'
    | 'kept_shared'
    | 'auth_revoked'
    | 'transient_error';

export interface WebhookCleanupResult {
    kind: 'installation' | 'repository_hook' | 'connection';
    /** Installation id, repository id or connection id. */
    target: string;
    /** A human name for the customer's to-do list (repository full name). */
    label?: string;
    outcome: WebhookCleanupOutcome;
    detail?: string;
}

/** Final outcomes need no retry; `transient_error` does. */
export const isFinalCleanupOutcome = (outcome: WebhookCleanupOutcome) =>
    outcome !== 'transient_error';

function statusOf(error: unknown): number | undefined {
    const e = error as {
        status?: unknown;
        statusCode?: unknown;
        response?: { status?: unknown };
        cause?: { response?: { status?: unknown } };
    };
    const candidates = [
        e?.status,
        e?.statusCode,
        e?.response?.status,
        e?.cause?.response?.status,
    ];
    const status = candidates.find((v) => typeof v === 'number');
    return status as number | undefined;
}

/** How a provider error ends a cleanup target. */
export function classifyCleanupError(
    error: unknown,
): Extract<
    WebhookCleanupOutcome,
    'auth_revoked' | 'already_absent' | 'transient_error'
> {
    const status = statusOf(error);
    if (status === 401 || status === 403) return 'auth_revoked';
    if (status === 404 || status === 410) return 'already_absent';
    return 'transient_error';
}

export const cleanupResult = (
    kind: WebhookCleanupResult['kind'],
    target: string | number,
    outcome: WebhookCleanupOutcome,
    extra: Pick<WebhookCleanupResult, 'label' | 'detail'> = {},
): WebhookCleanupResult => ({
    kind,
    target: String(target),
    outcome,
    ...extra,
});

/**
 * The per-repository part of a provider's cleanup: a repository hooked by
 * another connection is kept; otherwise `removeOne` removes our hook and
 * says whether there was one. Errors are classified per repository, so one
 * refusal never costs the others their cleanup.
 */
export async function cleanupRepositoryHooks<
    R extends { id: string | number },
>(input: {
    repositories: R[];
    hookedElsewhere: Set<string>;
    labelOf: (repository: R) => string | undefined;
    removeOne: (repository: R) => Promise<'removed' | 'already_absent'>;
    onError?: (
        repository: R,
        error: unknown,
        outcome: WebhookCleanupOutcome,
    ) => void;
}): Promise<WebhookCleanupResult[]> {
    const results: WebhookCleanupResult[] = [];
    for (const repository of input.repositories) {
        const label = input.labelOf(repository);
        if (input.hookedElsewhere.has(String(repository.id))) {
            results.push(
                cleanupResult('repository_hook', repository.id, 'kept_shared', {
                    label,
                }),
            );
            continue;
        }
        try {
            const outcome = await input.removeOne(repository);
            results.push(
                cleanupResult('repository_hook', repository.id, outcome, {
                    label,
                }),
            );
        } catch (error) {
            const outcome = classifyCleanupError(error);
            input.onError?.(repository, error, outcome);
            results.push(
                cleanupResult('repository_hook', repository.id, outcome, {
                    label,
                    detail: (error as Error)?.message,
                }),
            );
        }
    }
    return results;
}
