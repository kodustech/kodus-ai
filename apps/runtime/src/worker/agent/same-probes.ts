import { canonicalJson } from '@libs/runtime/contracts/derive-id';
import type { PlannedProbe } from '@libs/runtime/contracts/run-plan';

/** The browser steps without the name each screenshot is saved under: the planner names it after the file the copy is for. */
const comparedSpec = (spec: PlannedProbe['probe']['spec']) => (spec.kind === 'browser' ? { ...spec, steps: spec.steps.map((s) => ('screenshot' in s ? { screenshot: '' } : s)) } : spec);

/** What makes two planned probes one check: the route, what is sent and what is expected of it, never its id, its words or the file it is for. */
const checkKey = (p: PlannedProbe) =>
    canonicalJson({ entryPoint: p.entryPoint, spec: comparedSpec(p.probe.spec), compare: [...(p.probe.compare ?? [])].sort(), given: p.given ?? [], assertions: p.assertions ?? null });

/**
 * The plan's probes with each check once. The planner names one changed file per probe (`via`), so a route that reaches
 * four of them came as four copies of one request: each copy reset both machines again and was counted as another path
 * tested. The first copy stands and names the files of the others (`alsoVia`).
 */
export function eachCheckOnce(probes: readonly PlannedProbe[]): PlannedProbe[] {
    const kept = new Map<string, PlannedProbe>();
    for (const p of probes) {
        const key = checkKey(p);
        const first = kept.get(key);
        if (!first) {
            kept.set(key, p);
            continue;
        }
        const files = [...(p.via ? [p.via] : []), ...(p.alsoVia ?? [])].filter((f) => f !== first.via && !first.alsoVia?.includes(f));
        if (!files.length) continue;
        kept.set(key, first.via ? { ...first, alsoVia: [...(first.alsoVia ?? []), ...files] } : { ...first, via: files[0], ...(files.length > 1 ? { alsoVia: files.slice(1) } : {}) });
    }
    return [...kept.values()];
}
