import { classLabelWithTechnical } from './class-words';
import { findingClass } from './cwe-class';
import { huntsRuleAbuse } from './env-limits';
import { refutedReopenWhen } from './fix-queue';
import { buildInvestigationSystemPrompt } from './investigation';
import {
    buildFinalizeUserPrompt,
    buildLensFocus,
    buildLensSystemPrompt,
    buildMapUserPrompt,
    mappableCweId,
    VERIFY_SYSTEM_PROMPT,
    verifySystemPrompt,
    VULN_CLASSES,
} from './scan-prompts';
import { mergeMapPlan, rankCandidates, withRevisits } from './scan-units';

const FILE = 'src/coupons.ts';
const others = VULN_CLASSES.filter((c) => c !== 'rule_abuse');
const map = (ruleAbuse?: boolean) =>
    buildMapUserPrompt({
        repositoryFullName: 'org/shop',
        languages: ['typescript'],
        candidates: [],
        listing: [FILE],
        maxUnits: 5,
        ruleAbuse,
    });
const planned = (ruleAbuse?: boolean) =>
    mergeMapPlan({
        plan: [{ file: FILE, classes: ['authz', 'rule_abuse'] }],
        candidates: [],
        existingFiles: new Set([FILE]),
        maxUnits: 5,
        ruleAbuse,
    })[0].classes;

describe('rule abuse, while its switch is off', () => {
    it('is off unless the switch says so', () => {
        const before = process.env.API_SECURITY_SCAN_RULE_ABUSE;
        try {
            delete process.env.API_SECURITY_SCAN_RULE_ABUSE;
            expect(huntsRuleAbuse()).toBe(false);
            process.env.API_SECURITY_SCAN_RULE_ABUSE = 'true';
            expect(huntsRuleAbuse()).toBe(true);
        } finally {
            if (before === undefined)
                delete process.env.API_SECURITY_SCAN_RULE_ABUSE;
            else process.env.API_SECURITY_SCAN_RULE_ABUSE = before;
        }
    });

    it('is not offered to the planner, and not taken when it names it', () => {
        expect(map()).not.toContain('rule_abuse');
        expect(planned()).toEqual(['authz']);
    });

    it('still reads again a file with an open finding of the class', () => {
        const [unit] = withRevisits(
            [],
            [{ filePath: FILE, vulnerabilityClass: 'rule_abuse' }],
            new Set([FILE]),
        );
        expect(unit.classes).toEqual(['rule_abuse']);
    });

    it('leaves the prompts of every other class without its boundary', () => {
        for (const c of others) {
            expect(verifySystemPrompt(c)).toBe(VERIFY_SYSTEM_PROMPT);
            expect(buildLensSystemPrompt(c)).not.toMatch(/the rule itself/);
            expect(buildLensFocus(c)).not.toMatch(/the rule itself/);
        }
        expect(buildInvestigationSystemPrompt(others)).not.toMatch(
            /the rule itself/,
        );
    });
});

describe('rule abuse, when it is asked for', () => {
    it('is offered to the planner, for the few files that hold such a rule', () => {
        expect(map(true)).toContain('Pick rule_abuse only for the file');
        expect(planned(true)).toEqual(['authz', 'rule_abuse']);
    });

    it('never runs by default on a file the patterns or the planner did not pick it for', () => {
        const ranked = rankCandidates(
            {
                languages: [],
                hits: [],
                errors: [],
                files: {
                    'src/route.ts': {
                        entryPoints: 3,
                        authChecks: 0,
                        sinks: 1,
                        classes: ['injection'],
                    },
                },
            },
            10,
            ['src/route.ts', 'src/plain.ts'],
        );
        expect(ranked).toHaveLength(2);
        for (const c of ranked) expect(c.classes).not.toContain('rule_abuse');
    });

    it('tells who hunts and who checks that the rule is the boundary, and must be quoted', () => {
        for (const prompt of [
            buildLensSystemPrompt('rule_abuse'),
            buildLensFocus('rule_abuse'),
            buildInvestigationSystemPrompt(['authz', 'rule_abuse']),
            verifySystemPrompt('rule_abuse'),
        ]) {
            expect(prompt).toMatch(/one more boundary: the rule itself/);
            expect(prompt).toMatch(/must be quoted with its file and line/);
            expect(prompt).toMatch(/unique index/);
        }
    });

    it('keeps an exceeded limit in its class, and files an access bug as one', () => {
        expect(findingClass('rule_abuse', 'CWE-770')).toBe('rule_abuse');
        expect(findingClass('rule_abuse', 'CWE-837')).toBe('rule_abuse');
        expect(findingClass('rule_abuse', 'CWE-639')).toBe('authz');
    });

    it('names a weakness, not the category MITRE prohibits', () => {
        expect(mappableCweId(840)).toBeNull();
        const finalize = (vulnClass: 'rule_abuse' | 'authz') =>
            buildFinalizeUserPrompt({
                vulnClass,
                filePath: FILE,
                startLine: 1,
                endLine: 2,
                finding: 'f',
                code: 'c',
            });
        expect(finalize('rule_abuse')).toContain('CWE-837');
        expect(finalize('authz')).not.toContain('CWE-837');
    });

    it('is told to a person in plain words', () => {
        expect(classLabelWithTechnical('rule_abuse')).toBe(
            'Someone may get around a rule of the app, like using a one-time offer twice (rule abuse)',
        );
        expect(
            refutedReopenWhen({ vulnerabilityClass: 'rule_abuse' }),
        ).toContain('gets past the limit or the step');
    });
});
