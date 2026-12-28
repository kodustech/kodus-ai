// Blocker signatures the cell and the product both name, defined once. The
// cell sends one as a blocker's `signature`; the blocker catalog
// (libs/runtime/blockers) keys its card on the same constant.

/**
 * A process inside an image builder killed for its memory (kind resources).
 * The cell's message reads "...build <service> passed <limit>, the memory each
 * build got (...)". The repository's build needs more memory than one build
 * gets, so the card offers a larger machine or a lighter build, never a retry
 * at the same size, and a setup does not rewrite the recipe for it. A service
 * killed for memory outside a build stays `out_of_memory`.
 */
export const BUILD_OOM_SIGNATURE = 'build_out_of_memory';

/**
 * A service of the project killed for its memory limit while the project came
 * up (cell driver ErrServiceOOM).
 */
export const COMPOSE_UP_OOM_SIGNATURE = 'compose_up_oom';

/** A service of the project killed for its memory outside a build (kind resources). */
export const OUT_OF_MEMORY_SIGNATURE = 'out_of_memory';

/**
 * The boot failures whose card's first fix is the next machine size (blockers/rules/build.ts): a service or a build
 * killed for its memory. A Run that ended on one says so, and its page offers the resize in one click
 * (run/run-diagnosis.ts, the web's Run page). The catalog spec keeps the two in step.
 */
export const LARGER_MACHINE_SIGNATURES: ReadonlySet<string> = new Set([OUT_OF_MEMORY_SIGNATURE, BUILD_OOM_SIGNATURE, COMPOSE_UP_OOM_SIGNATURE]);
