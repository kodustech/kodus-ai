// Limits both sides of the queue default to (the worker's config.ts and the API's runtime-api.config.ts).
/** The share of a Run's measured changed lines that must run for it to stay green, in percent, when RUNTIME_EXERCISED_LINES_THRESHOLD_PERCENT (the API: API_RUNTIME_EXERCISED_LINES_THRESHOLD_PERCENT) is unset. */
export const DEFAULT_EXERCISED_LINES_THRESHOLD_PERCENT = 50;
