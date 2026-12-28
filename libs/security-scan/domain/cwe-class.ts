/**
 * The class a finding is filed under, from the weakness it names. A lens
 * hunts one class, but a model reading a handler reports what it sees there:
 * the access-control lens reports the SQL injection in an unguarded route,
 * the data-exposure lens the password written in the connection string.
 * Filed under the lens, such a finding takes the wrong plain-language words,
 * the wrong fix step and the wrong verifier focus; and the same bug found by
 * its own lens is then dropped as a repeat of it (same CWE family), so the
 * wrong class is the one that ships.
 *
 * The CWE is the model's own structured answer about the weakness (the
 * finalize step names it from a fixed list). Only a CWE that belongs to
 * exactly one class moves the finding; a weakness two class briefs both hunt
 * (TLS verification off, brute force, CWE-287 improper authentication), a
 * generic parent (CWE-200, CWE-284),
 * or no CWE at all keeps the lens's class. The issue identity is unaffected:
 * it keys on the CWE family, never on the class (scan-fingerprint.ts).
 */
import { cweId } from '@libs/issues/domain/scan-fingerprint';

import type { VulnClass } from './surface/surface.types';

export const CLASS_CWES: Partial<Record<VulnClass, number[]>> = {
    injection: [
        // injection in general (the class's default CWE)
        74,
        // SQL / NoSQL
        89, 564, 943,
        // OS command, argument
        77, 78, 88,
        // code evaluation, template
        94, 95, 97, 1336,
        // XSS
        79, 80, 83, 87,
        // path traversal
        22, 23, 35, 36, 73,
        // deserialization, XXE, open redirect, LDAP/XPath, CRLF
        502, 611, 776, 827, 601, 90, 91, 643, 93, 113,
    ],
    ssrf: [918, 441],
    authz: [285, 306, 566, 639, 862, 863, 915],
    secret_identity: [
        // hard-coded secrets and keys
        259, 321, 547, 798,
        // password storage
        256, 257, 261, 916,
        // weak crypto and randomness
        326, 327, 328, 330, 331, 338,
        // signatures, spoofed or replayed identity, session fixation
        347, 290, 294, 384,
    ],
    data_exposure: [209, 359, 497, 532],
    misconfiguration: [352, 489, 614, 942, 1004, 1275, 434],
    resource_exhaustion: [400, 405, 407, 409, 674, 770, 834, 1050, 1333],
};

const CLASS_OF = new Map<number, VulnClass>(
    Object.entries(CLASS_CWES).flatMap(([cls, ids]) =>
        (ids ?? []).map((id) => [id, cls as VulnClass] as [number, VulnClass]),
    ),
);

/** The class this CWE belongs to alone, or undefined. */
export function classOfCwe(cwe?: string): VulnClass | undefined {
    const id = cweId(cwe);
    return id === null ? undefined : CLASS_OF.get(id);
}

/**
 * The class a lens's finding is filed under: the one its CWE belongs to,
 * else the lens's. The AI-features lens keeps its own: its class is where the
 * bug lives (a model's prompt or tool), and its findings name every kind of
 * CWE (an unchecked tool call is CWE-862, yet it is the model's word that
 * reaches it). The rule-abuse lens keeps what reads as unbounded use: a limit
 * the application sets and does not hold is its rule, not a lack of memory.
 */
export function findingClass(lens: VulnClass, cwe?: string): VulnClass {
    if (lens === 'llm') return lens;
    const named = classOfCwe(cwe);
    if (lens === 'rule_abuse' && named === 'resource_exhaustion') return lens;
    return named ?? lens;
}
