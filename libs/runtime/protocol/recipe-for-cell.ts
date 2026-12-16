import * as yaml from 'js-yaml';

import { UNTRUSTED_YAML } from './yaml-limits';

/**
 * Recipe keys only the product and the worker read: the cell is handed the recipe without them. A cell base built before a key
 * existed refuses it (its suite block refuses unknown keys), and the cell has no use for them. `suite.pr_selection` picks a PR's
 * specs before any claim is asked for (docs/runtime/e2e-suites.md 6.3).
 */
const WORKER_ONLY_SUITE_KEYS = ['pr_selection', 'ci_result'] as const;

/** The recipe text as the cell gets it: unchanged unless it carries a worker-only key, which is then removed. Text that does not parse is returned as is, for the cell to refuse. */
export function recipeContentForCell(content: string): string {
    if (!WORKER_ONLY_SUITE_KEYS.some((k) => content.includes(k))) return content;
    let doc: unknown;
    try {
        doc = yaml.load(content, { ...UNTRUSTED_YAML, schema: yaml.CORE_SCHEMA });
    } catch {
        return content;
    }
    const suite = doc && typeof doc === 'object' && !Array.isArray(doc) ? (doc as Record<string, unknown>).suite : undefined;
    if (!suite || typeof suite !== 'object' || Array.isArray(suite) || !WORKER_ONLY_SUITE_KEYS.some((k) => k in (suite as object))) return content;
    const kept = Object.fromEntries(Object.entries(suite as Record<string, unknown>).filter(([k]) => !(WORKER_ONLY_SUITE_KEYS as readonly string[]).includes(k)));
    return yaml.dump({ ...(doc as Record<string, unknown>), suite: kept }, { schema: yaml.CORE_SCHEMA, lineWidth: -1, noRefs: true });
}
