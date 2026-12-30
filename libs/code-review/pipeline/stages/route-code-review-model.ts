import { isByokConfig, LLM_TASK, type NormalizedModel } from '@libs/llm/byok-config';
import { resolveTaskSlot } from '@libs/llm/resolve-task-model';
import { overrideContext } from '@libs/llm/routing-strategy';

/**
 * The model a review runs on for an org's stored BYOK config — the
 * `codeReviewHeavy` task for a heavy review, `codeReview` otherwise — as
 * ValidateConfigStage writes it into the review config: the routed slot (the
 * id or NAME override applied), or nothing — the env/managed default —
 * when there is no config or the routing is blocked. ValidateConfigStage and
 * the evals' review harness (evals/shared/review-stage.js) both call this.
 */
export function routeCodeReviewModel(
    storedConfig: unknown,
    codeReviewConfig: { byokModelId?: string; byokModel?: string },
    heavy = false,
): {
    resolvedModelSlot: NormalizedModel | undefined;
    /** A config is stored but routes the codeReview task nowhere. */
    blocked: boolean;
    reason?: string;
} {
    // Resolve the codeReview task's slot + verdict through the single
    // resolution primitive. A null/absent config yields a null slot → the
    // env/managed default downstream.
    const { slot: routedMain, verdict } = isByokConfig(storedConfig)
        ? resolveTaskSlot(
              storedConfig,
              heavy ? LLM_TASK.codeReviewHeavy : LLM_TASK.codeReview,
              {
              // byokModelId (id) wins over the byokModel NAME; the strategy
              // handles the id-THEN-name match (REQ-COMPAT-01).
                  ctx: overrideContext(
                      codeReviewConfig.byokModelId,
                      codeReviewConfig.byokModel,
                  ),
              },
          )
        : { slot: null, verdict: null };

    return {
        // `routedMain` already has the id/NAME override applied and carries the
        // ciphertext verbatim (resolveTaskSlot never decrypts — T-04-01-01).
        resolvedModelSlot:
            routedMain && isByokConfig(storedConfig) ? routedMain : undefined,
        blocked: isByokConfig(storedConfig) && !verdict?.modelId,
        ...(verdict?.reason ? { reason: verdict.reason } : {}),
    };
}

/**
 * The model a review's single-model steps run on, by mode. Ultra runs them on
 * the org's `codeReview` model: a repository's model applies to Balanced and
 * Heavy only. The approval cron calls this too, so an eligibility verdict the
 * review stored is found again under the same model.
 */
export function routeReviewModelForMode(
    storedConfig: unknown,
    codeReviewConfig: { byokModelId?: string; byokModel?: string },
    mode: { heavy?: boolean; ultra?: boolean },
): ReturnType<typeof routeCodeReviewModel> {
    return mode.ultra
        ? routeCodeReviewModel(storedConfig, {}, false)
        : routeCodeReviewModel(storedConfig, codeReviewConfig, !!mode.heavy);
}
