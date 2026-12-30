/**
 * The words a vulnerability class is shown with, for a reader who is not a
 * security specialist: what can happen first, the technical name only as a
 * detail. The same words show beside proven, unproven, refuted and unread
 * findings, so they say what may happen, never that it did. Pure, types only:
 * the web imports it.
 */
import type { VulnClass } from './surface/surface.types';

/** What can happen, as part of a sentence ("At src/a.ts:12, ..."). */
export const CLASS_IMPACT: Record<VulnClass, string> = {
    authz: 'someone may read or change data, or run actions, they should not',
    injection: 'input may run as code or as part of a query',
    ssrf: 'the server may be made to call addresses it should not reach',
    data_exposure: 'private data may reach someone who should not see it',
    secret_identity: 'a credential or an identity may be used by someone else',
    misconfiguration: 'a setting may leave a way in open',
    resource_exhaustion: 'requests may use up memory, time or money',
    llm: 'the AI feature may be steered into doing something it should not',
    rule_abuse:
        'someone may get around a rule of the app, like using a one-time offer twice',
};

/** The same, as an open question ("Open question: at src/a.ts:12, ...?"). */
export const CLASS_QUESTION: Record<VulnClass, string> = {
    authz: 'can someone read or change data, or run actions, they should not',
    injection: 'can input run as code or as part of a query',
    ssrf: 'can the server be made to call addresses it should not reach',
    data_exposure: 'can private data reach someone who should not see it',
    secret_identity: 'can a credential or an identity be used by someone else',
    misconfiguration: 'does a setting leave a way in open',
    resource_exhaustion: 'can requests use up memory, time or money',
    llm: 'can the AI feature be steered into doing something it should not',
    rule_abuse:
        'can someone get around a rule of the app, like using a one-time offer twice',
};

/** The technical name, lower case, shown only as a detail. */
export const CLASS_TECHNICAL: Record<VulnClass, string> = {
    authz: 'authorization',
    injection: 'injection',
    ssrf: 'SSRF',
    data_exposure: 'data exposure',
    secret_identity: 'secret or identity',
    misconfiguration: 'misconfiguration',
    resource_exhaustion: 'resource exhaustion',
    llm: 'AI feature',
    rule_abuse: 'rule abuse',
};

const has = <T>(map: Record<string, T>, key: string | undefined) =>
    !!key && Object.prototype.hasOwnProperty.call(map, key);

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** "Input may run as code or as part of a query": a class named alone. */
export const classLabel = (vulnerabilityClass: string | undefined) =>
    has(CLASS_IMPACT, vulnerabilityClass)
        ? capital(CLASS_IMPACT[vulnerabilityClass as VulnClass])
        : capital(vulnerabilityClass ?? 'security');

/** "Injection", "SSRF": the technical name as a detail; undefined when unknown. */
export const classTechnicalLabel = (vulnerabilityClass: string | undefined) =>
    has(CLASS_TECHNICAL, vulnerabilityClass)
        ? capital(CLASS_TECHNICAL[vulnerabilityClass as VulnClass])
        : undefined;

/** "Input may run as code or as part of a query (injection)". */
export const classLabelWithTechnical = (
    vulnerabilityClass: string | undefined,
) => {
    const technical = has(CLASS_TECHNICAL, vulnerabilityClass)
        ? CLASS_TECHNICAL[vulnerabilityClass as VulnClass]
        : undefined;
    return technical
        ? `${classLabel(vulnerabilityClass)} (${technical})`
        : classLabel(vulnerabilityClass);
};

/** "input may run as code or as part of a query (injection)", or undefined when unknown. */
export const classImpact = (vulnerabilityClass: string | undefined) =>
    has(CLASS_IMPACT, vulnerabilityClass)
        ? `${CLASS_IMPACT[vulnerabilityClass as VulnClass]} (${CLASS_TECHNICAL[vulnerabilityClass as VulnClass]})`
        : undefined;

/** "can input run as code or as part of a query (injection)", or the generic question. */
export const classQuestion = (vulnerabilityClass: string | undefined) =>
    has(CLASS_QUESTION, vulnerabilityClass)
        ? `${CLASS_QUESTION[vulnerabilityClass as VulnClass]} (${CLASS_TECHNICAL[vulnerabilityClass as VulnClass]})`
        : 'is there a real security issue';
