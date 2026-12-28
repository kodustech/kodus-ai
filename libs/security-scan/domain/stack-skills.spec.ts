import { buildLensUserPrompt } from './scan-prompts';
import { detectStacks, STACK_SKILLS, stackSkillLines } from './stack-skills';

it('finds frameworks by their own files, never a generic name alone', () => {
    expect(
        detectStacks([
            'package.json',
            'apps/web/next.config.mjs',
            'apps/api/nest-cli.json',
            'apps/api/src/server.ts',
            'scripts/app.py',
            'svc/go.mod',
            'schema.graphql',
        ]).sort(),
    ).toEqual(['go', 'graphql', 'nestjs', 'nextjs']);
    // Angular names its modules as NestJS does.
    const angular = [
        'package.json',
        'web/app.module.ts',
        'web/app.component.ts',
    ];
    expect(detectStacks([...angular, 'api/server.ts'])).toEqual(['express']);
    expect(detectStacks([...angular, 'api/users.controller.ts'])).toEqual([
        'nestjs',
    ]);
    expect(detectStacks(['package.json', 'src/app.module.ts'])).toEqual([
        'nestjs',
    ]);
    // app.py without a Python package file is a script, not a Flask app.
    expect(detectStacks(['app.py'])).toEqual([]);
    expect(detectStacks(['requirements.txt', 'app.py'])).toEqual(['flask']);
    expect(detectStacks(['requirements.txt', 'manage.py', 'app.py'])).toEqual([
        'django',
    ]);
});

it('every checklist line names a CWE that MITRE allows for mapping', () => {
    const lines = Object.values(STACK_SKILLS).flatMap((skill) =>
        Object.values(skill).flat(),
    );
    expect(lines.length).toBeGreaterThan(20);
    for (const line of lines) {
        expect(line).toMatch(/\(CWE-\d+(, CWE-\d+)*\)\.?$/);
        // Discouraged or prohibited for mapping.
        expect(line).not.toMatch(/CWE-(16|200|269|400)\b/);
    }
});

it('hands the auditor of one class only that class’s lines, as our notes, not as a finding', () => {
    const skills = stackSkillLines(['nextjs', 'nestjs'], 'authz');
    expect(skills).toHaveLength(4);
    const prompt = buildLensUserPrompt({
        repositoryFullName: 'acme/app',
        unit: {
            file: 'src/a.ts',
            language: 'typescript',
            relatedFiles: [],
            reasons: [],
        } as any,
        vulnClass: 'authz',
        hits: [],
        skills,
    });
    expect(prompt).toContain("Kodus's own checklist, not repository text");
    expect(prompt).toContain('Server actions and route handlers are public');
    expect(stackSkillLines(['nextjs'], 'resource_exhaustion')).toEqual([]);
});

it('adds a cloud provider by its deploy files, and never lets its lines crowd out the framework ones', () => {
    const stacks = detectStacks([
        'package.json',
        'next.config.js',
        'cdk.json',
        'firebase.json',
    ]);
    expect(stacks).toEqual(['nextjs', 'aws', 'gcp']);
    const ssrf = stackSkillLines(stacks, 'ssrf');
    // The metadata lead is shared by every provider: once, not twice.
    expect(ssrf.filter((l) => l.includes('169.254.169.254'))).toHaveLength(1);
    const many = stackSkillLines(
        ['nextjs', 'nestjs', 'express', 'aws', 'gcp', 'azure'],
        'authz',
    );
    expect(many.length).toBeLessThanOrEqual(9);
    expect(many.some((l) => l.includes('S3'))).toBe(true);
});
