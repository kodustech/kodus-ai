import {
    CLASS_IMPACT,
    CLASS_QUESTION,
    CLASS_TECHNICAL,
    classImpact,
    classLabel,
    classLabelWithTechnical,
    classQuestion,
    classTechnicalLabel,
} from './class-words';
import { VULN_CLASSES } from './scan-prompts';

/** Words a reader with no security background would not know. */
const JARGON =
    /\b(SSRF|IDOR|XSS|CWE|IAM|OIDC|authz|authorization|injection|misconfiguration|exhaustion|sink|taint|reachab\w*|posture)\b/i;

describe('class words', () => {
    it.each(VULN_CLASSES)(
        '%s has plain words that say what can happen, and a technical name',
        (c) => {
            const label = classLabel(c);
            expect(label).toBeTruthy();
            expect(label).not.toBe(c);
            expect(label).not.toMatch(JARGON);
            expect(CLASS_QUESTION[c]).not.toMatch(JARGON);
            // Hedged: the same words show beside unproven and unread findings.
            expect(CLASS_IMPACT[c]).toMatch(/\bmay\b/);
            expect(CLASS_TECHNICAL[c]).toBeTruthy();
            expect(classTechnicalLabel(c)).toBeTruthy();
        },
    );

    it('puts the plain words first and the technical name after them', () => {
        expect(classLabel('ssrf')).toBe(
            'The server may be made to call addresses it should not reach',
        );
        expect(classLabelWithTechnical('ssrf')).toBe(
            'The server may be made to call addresses it should not reach (SSRF)',
        );
        expect(classImpact('injection')).toBe(
            'input may run as code or as part of a query (injection)',
        );
        expect(classQuestion('authz')).toBe(
            'can someone read or change data, or run actions, they should not (authorization)',
        );
    });

    it('falls back without claiming anything for an unknown class', () => {
        expect(classQuestion(undefined)).toBe('is there a real security issue');
        expect(classImpact('other')).toBeUndefined();
        expect(classTechnicalLabel('other')).toBeUndefined();
        expect(classLabel(undefined)).toBe('Security');
    });
});
