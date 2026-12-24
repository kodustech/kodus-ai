import * as yaml from 'js-yaml';

import { UNTRUSTED_YAML } from './yaml-limits';

/**
 * Recipe keys only the product and the worker read: the cell is handed the recipe without them. A cell base built before a key
 * existed refuses it (its suite block refuses unknown keys), and the cell has no use for them. `suite.pr_selection` picks a PR's
 * specs before any claim is asked for (docs/runtime/e2e-suites.md 6.3); `fail_fast` and `batch` only change how the worker hands
 * specs to the runner (section 6.2).
 */
const WORKER_ONLY_SUITE_KEYS = ['pr_selection', 'ci_result', 'fail_fast', 'batch'] as const;
/**
 * The shard ceiling a cell base built before the limit was raised still accepts. A larger `suite.shards` is a worker-only ceiling the
 * cell never acts on, so it is left out of the cell's copy; a smaller one stays, so the text of every recipe that booted before is
 * unchanged.
 */
const OLDEST_CELL_SHARD_LIMIT = 16;

const stripped = (suite: Record<string, unknown>, key: string): boolean =>
    (WORKER_ONLY_SUITE_KEYS as readonly string[]).includes(key) || (key === 'shards' && typeof suite.shards === 'number' && suite.shards > OLDEST_CELL_SHARD_LIMIT);

/** The recipe text as the cell gets it: unchanged unless it carries a worker-only key, which is then removed. Text that does not parse is returned as is, for the cell to refuse. */
export function recipeContentForCell(content: string): string {
    if (!WORKER_ONLY_SUITE_KEYS.some((k) => content.includes(k)) && !content.includes('shards')) return content;
    let doc: unknown;
    try {
        doc = yaml.load(content, { ...UNTRUSTED_YAML, schema: yaml.CORE_SCHEMA });
    } catch {
        return content;
    }
    const suite = doc && typeof doc === 'object' && !Array.isArray(doc) ? (doc as Record<string, unknown>).suite : undefined;
    if (!suite || typeof suite !== 'object' || Array.isArray(suite)) return content;
    const s = suite as Record<string, unknown>;
    if (!Object.keys(s).some((k) => stripped(s, k))) return content;
    const kept = Object.fromEntries(Object.entries(s).filter(([k]) => !stripped(s, k)));
    return yaml.dump({ ...(doc as Record<string, unknown>), suite: kept }, { schema: yaml.CORE_SCHEMA, lineWidth: -1, noRefs: true });
}
