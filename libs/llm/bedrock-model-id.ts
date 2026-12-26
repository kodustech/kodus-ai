/**
 * Repair a Bedrock model id that AWS cannot serve as written.
 *
 * Claude on Bedrock lost on-demand throughput at 3.7. From that generation on,
 * naming the foundation model directly is rejected outright:
 *
 *   Invocation of model ID anthropic.claude-sonnet-4-6 with on-demand
 *   throughput isn't supported. Retry your request with the ID or ARN of an
 *   inference profile that contains this model.
 *
 * The fix AWS asks for is a geography-prefixed cross-region inference profile —
 * `us.`, `eu.`, `apac.` or `global.` — and four of the five Bedrock-Claude slots
 * in production already carry one. The fifth does not, and has therefore never
 * worked. It sits in a `fallback`, which is why nobody noticed: a fallback only
 * runs once the primary has already failed, so its error arrives inside an
 * outage rather than on its own.
 *
 * Repairing rather than reporting, because a bare `anthropic.*` id is not a
 * preference AWS happens to disagree with — it is unusable, every time, for
 * everyone. There is nothing for the user to decide.
 *
 * Deliberately narrow: the Anthropic family above, and one Amazon family AWS
 * serves only through an inference profile (see `PROFILE_ONLY_GLOBAL`). The
 * other families on Bedrock (`moonshotai.*`, `minimax.*`, `openai.*`, `xai.*`)
 * appear in production both bare and prefixed, and no error has been observed
 * for the bare ones. Repairing on a guess would break ids that work today to
 * fix ones nobody has shown are broken.
 */

/** Already an inference profile, an ARN, or something we should not touch. */
const ALREADY_ROUTED = /^(us|eu|apac|global|us-gov)\.|^arn:/i;

/** A bare Anthropic foundation-model id: `anthropic.claude-…`. */
const BARE_ANTHROPIC = /^anthropic\./i;

/**
 * The bare ids AWS does serve on demand, which must NOT be prefixed.
 *
 * The rule above is generational, not universal: Claude 3.x launched as
 * on-demand foundation models and still answers to its bare id. Prefixing one
 * is not a repair — it moves a working slot onto a cross-region profile,
 * changing where the call routes and how it bills, and failing outright in an
 * account that has no such profile. There is nothing broken to fix.
 *
 * 3.7 is excluded on purpose: it shipped requiring an inference profile, so it
 * belongs with the generations this module repairs. The exemption covers only
 * what AWS has been observed serving bare, and everything newer keeps the
 * repair by default — which is the safe direction, since every Claude
 * generation since 3.7 has been profile-only.
 */
const SERVED_BARE_ON_DEMAND = /^anthropic\.claude-3-(opus|sonnet|haiku|5-)/i;

/**
 * The models AWS serves ONLY through an inference profile, with no geography
 * profile to fall back on.
 *
 * `amazon.ergo-1.0` reports
 * `inferenceTypesSupported: ["INFERENCE_PROFILE"]` and no `ON_DEMAND`, so its
 * bare id is rejected outright. The geography prefix above does not help: in
 * `ap-southeast-1` the only Ergo profile AWS lists is
 * `global.amazon.ergo-1.0` — there is no `apac.amazon.ergo-1.0` — so the profile
 * that works is the routing-anywhere one, in every region.
 *
 * Narrow on purpose: a family with a working geography profile keeps using it,
 * which keeps the traffic inside the geography.
 */
const PROFILE_ONLY_GLOBAL = /^amazon\.ergo-/i;

/**
 * The geography prefix for a region. AWS names cross-region profiles after the
 * geography, not the region: every `eu-*` region shares `eu.`, every `ap-*`
 * shares `apac.`. `global.` is the routing-anywhere profile and is not derived
 * from a region, so it is never inferred here.
 */
export function bedrockGeographyPrefix(region?: string): string {
    const r = (region ?? '').trim().toLowerCase();
    if (r.startsWith('eu-')) {
        return 'eu.';
    }
    if (r.startsWith('ap-')) {
        return 'apac.';
    }
    // us-* and anything unrecognized: `us.` is the default region's geography,
    // and the slot's own default region is us-east-1.
    return 'us.';
}

/**
 * The model id to send to Bedrock. Returns the input unchanged unless AWS
 * refuses it as written: a bare Anthropic id, or a model that exists only as an
 * inference profile.
 */
export function repairBedrockModelId(model: string, region?: string): string {
    const id = (model ?? '').trim();
    if (!id || ALREADY_ROUTED.test(id)) {
        return model;
    }
    if (PROFILE_ONLY_GLOBAL.test(id)) {
        return `global.${id}`;
    }
    if (!BARE_ANTHROPIC.test(id) || SERVED_BARE_ON_DEMAND.test(id)) {
        return model;
    }
    return `${bedrockGeographyPrefix(region)}${id}`;
}
