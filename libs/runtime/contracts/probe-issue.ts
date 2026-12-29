import type { z } from 'zod';

import { BROWSER_STEP_KINDS } from '@libs/runtime/probe/probe.schema';

type Issue = z.core.$ZodIssue;

/** A key as the model wrote it, when it reads as the name of a field: anything else it wrote never goes into a reason. */
const word = (key: string) => (key.length <= 24 && /^[a-z]+(?:[_A-Z][a-z]+)*$/.test(key) ? `"${key}"` : 'one that is no word');

/** Where the issue is. A header's name is the model's own text, and may be a credential put on the wrong side: never named. */
const placeOf = (path: readonly PropertyKey[]) => path.map((key, i) => (path[i - 1] === 'headers' ? '*' : String(key))).join('.') || 'probe';

/**
 * The shape a value was meant to have among the ones allowed: the one that shares its kind, then the one with the least
 * wrong. Undefined when it is like none of them.
 */
function meantBranch(branches: readonly Issue[][]): Issue[] | undefined {
    const otherKind = (b: readonly Issue[]) => b.some((i) => i.path[0] === 'kind');
    // Shapes told apart by their one key (a browser step): a key it does not have is another shape's.
    const otherKey = (b: readonly Issue[]) => b.some((i) => i.path.length === 0 && i.code === 'unrecognized_keys');
    const alike = branches.filter((b) => !(branches.some(otherKind) ? otherKind(b) : otherKey(b)));
    return [...alike].sort((a, b) => a.length - b.length)[0];
}

function said(issue: Issue, at: readonly PropertyKey[]): string[] {
    const path = [...at, ...issue.path];
    const where = placeOf(path);
    if (issue.code === 'invalid_union') {
        const meant = meantBranch(issue.errors);
        if (meant) return meant.flatMap((i) => said(i, path));
        return [`${where}: ${path.at(-1) === 'spec' ? 'kind must be http, sql or browser' : path.at(-2) === 'steps' ? `one action a step, one of ${BROWSER_STEP_KINDS.join(', ')}` : 'none of the allowed shapes'}`];
    }
    if (issue.code === 'unrecognized_keys') return [`${where}: Unrecognized key: ${issue.keys.slice(0, 3).map(word).join(', ')}`];
    if (issue.code === 'invalid_type' && issue.expected === 'tuple') return [`${where}: must be a list of two, ["selector", "${path.at(-1) === 'getAttribute' ? 'attribute' : 'text'}"]`];
    return [`${where}: ${issue.message}`];
}

/**
 * What is wrong with a probe the model submitted, precise enough to fix: the field, inside the shape it was meant to have.
 * A union alone says "Invalid input", and a planner that reads only that sends the same probe again until its plan is lost
 * (seen on a real PR: three submissions, no probe).
 */
export const probeIssues = (error: z.ZodError): string => error.issues.flatMap((i) => said(i, [])).slice(0, 3).join('; ') || 'invalid probe';
