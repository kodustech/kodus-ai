import { CLASS_CWES, classOfCwe, findingClass } from './cwe-class';

describe('findingClass', () => {
    it('files a SQL injection the access-control lens reported as an injection', () => {
        expect(findingClass('authz', 'CWE-89')).toBe('injection');
    });

    it('files a hard-coded password the data-exposure lens reported as a secret', () => {
        expect(findingClass('data_exposure', 'CWE-798')).toBe(
            'secret_identity',
        );
    });

    it('files a finding named only as an injection in general as an injection', () => {
        // CWE-74 is the injection class's default: it names no other class.
        expect(findingClass('authz', 'CWE-74')).toBe('injection');
    });

    it("keeps a lens's own weakness in its class", () => {
        expect(findingClass('authz', 'CWE-862')).toBe('authz');
        expect(findingClass('authz', 'CWE-306')).toBe('authz');
        expect(findingClass('injection', 'CWE-78')).toBe('injection');
    });

    it('keeps the lens for a weakness two classes both hunt, or a generic parent', () => {
        // TLS verification off: in the secrets and the misconfiguration briefs.
        expect(findingClass('misconfiguration', 'CWE-295')).toBe(
            'misconfiguration',
        );
        expect(findingClass('secret_identity', 'CWE-295')).toBe(
            'secret_identity',
        );
        // Unlimited guessing: resource exhaustion or identity.
        expect(findingClass('resource_exhaustion', 'CWE-307')).toBe(
            'resource_exhaustion',
        );
        // CWE-200 is what an IDOR is often called too.
        expect(findingClass('authz', 'CWE-200')).toBe('authz');
        expect(findingClass('data_exposure', 'CWE-200')).toBe('data_exposure');
    });

    it('keeps the lens when there is no CWE', () => {
        expect(findingClass('misconfiguration', undefined)).toBe(
            'misconfiguration',
        );
        expect(findingClass('authz', 'not a cwe')).toBe('authz');
    });

    it('never moves a finding of the AI-features lens', () => {
        expect(findingClass('llm', 'CWE-862')).toBe('llm');
        expect(findingClass('llm', 'CWE-89')).toBe('llm');
    });

    it('reads the CWE as the finalize step and models spell it', () => {
        expect(classOfCwe('CWE 1004')).toBe('misconfiguration');
        expect(classOfCwe('cwe-918')).toBe('ssrf');
        expect(classOfCwe('CWE-1333')).toBe('resource_exhaustion');
    });

    it('gives each CWE at most one class', () => {
        const ids = Object.values(CLASS_CWES).flat();
        expect(new Set(ids).size).toBe(ids.length);
    });
});
