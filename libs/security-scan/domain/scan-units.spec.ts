import type { SurfaceMap } from './surface/surface.types';
import type { ScanUnit } from './security-scan.types';
import {
    heuristicUnits,
    isNonProductionPath,
    languageOf,
    LEAD_REASON,
    leadUnits,
    mergeMapPlan,
    withRevisits,
    rankCandidates,
    unitId,
} from './scan-units';

const surface = (files: SurfaceMap['files']): SurfaceMap => ({
    languages: ['typescript'],
    hits: [],
    files,
    errors: [],
});

describe('rankCandidates', () => {
    it('does not rank a route above the others for calling a model', () => {
        const hit = (file: string, vulnClass: 'llm' | 'injection') => ({
            file,
            line: 1,
            text: '',
            patternId: 'x',
            role: 'sink' as const,
            language: 'typescript',
            vulnClass,
        });
        const ranked = rankCandidates({
            ...surface({
                'src/chat.ts': {
                    entryPoints: 1,
                    authChecks: 0,
                    sinks: 1,
                    classes: ['llm'],
                },
                'src/users.ts': {
                    entryPoints: 1,
                    authChecks: 0,
                    sinks: 1,
                    classes: ['injection'],
                },
            }),
            hits: [hit('src/chat.ts', 'llm'), hit('src/users.ts', 'injection')],
        });
        expect(ranked.map((c) => c.file)).toEqual([
            'src/users.ts',
            'src/chat.ts',
        ]);
    });

    it('reads AI features only where a model or MCP call was seen', () => {
        const ranked = rankCandidates(
            surface({
                'src/chat.ts': {
                    entryPoints: 1,
                    authChecks: 0,
                    sinks: 1,
                    classes: ['llm'],
                },
                'src/routes.ts': {
                    entryPoints: 1,
                    authChecks: 0,
                    sinks: 0,
                    classes: [],
                },
            }),
            undefined,
            ['src/chat.ts', 'src/routes.ts', 'src/lib/util.ts'],
        );
        const classesOf = (file: string) =>
            ranked.find((c) => c.file === file)?.classes;
        expect(classesOf('src/chat.ts')).toContain('llm');
        expect(classesOf('src/routes.ts')).not.toContain('llm');
        // A source file the patterns did not map reads every other lens.
        expect(classesOf('src/lib/util.ts')).toEqual([
            'authz',
            'injection',
            'ssrf',
            'data_exposure',
            'secret_identity',
            'misconfiguration',
            'resource_exhaustion',
        ]);
    });

    it('puts outside input meeting a dangerous operation first', () => {
        const ranked = rankCandidates(
            surface({
                'src/util.ts': {
                    entryPoints: 0,
                    authChecks: 0,
                    sinks: 1,
                    classes: ['injection'],
                },
                'src/api.ts': {
                    entryPoints: 2,
                    authChecks: 0,
                    sinks: 1,
                    classes: ['injection'],
                },
                'src/routes.ts': {
                    entryPoints: 3,
                    authChecks: 3,
                    sinks: 0,
                    classes: [],
                },
            }),
        );
        expect(ranked.map((c) => c.file)).toEqual([
            'src/api.ts',
            'src/util.ts',
            'src/routes.ts',
        ]);
    });

    it('checks an entry point for authorization, injection, misconfiguration and resource exhaustion even without a sink', () => {
        const [only] = rankCandidates(
            surface({
                'src/routes.ts': {
                    entryPoints: 1,
                    authChecks: 0,
                    sinks: 0,
                    classes: [],
                },
            }),
        );
        expect(only.classes).toEqual([
            'authz',
            'injection',
            'misconfiguration',
            'resource_exhaustion',
        ]);
    });

    it('drops a file with nothing to check', () => {
        expect(
            rankCandidates(
                surface({
                    'src/a.ts': {
                        entryPoints: 0,
                        authChecks: 1,
                        sinks: 0,
                        classes: [],
                    },
                }),
            ),
        ).toEqual([]);
    });
});

describe('mergeMapPlan', () => {
    const candidates = rankCandidates(
        surface({
            'src/api.ts': {
                entryPoints: 1,
                authChecks: 0,
                sinks: 1,
                classes: ['injection'],
            },
            'src/util.ts': {
                entryPoints: 0,
                authChecks: 0,
                sinks: 1,
                classes: ['ssrf'],
            },
        }),
    );
    const existing = new Set([
        'src/api.ts',
        'src/util.ts',
        'src/service.ts',
        'src/db/helper.ts',
    ]);

    it('keeps the planner order and drops paths that do not exist', () => {
        const units = mergeMapPlan({
            plan: [
                { file: 'src/ghost.ts', classes: ['injection'], priority: 99 },
                {
                    file: './src/api.ts',
                    relatedFiles: [
                        'src/service.ts',
                        'src/ghost.ts',
                        'src/api.ts',
                    ],
                    classes: ['injection', 'authz', 'xss'],
                    priority: 95,
                    reason: 'controller that queries by id',
                },
            ],
            candidates,
            existingFiles: existing,
            maxUnits: 10,
        });

        expect(units[0]).toEqual(
            expect.objectContaining({
                file: 'src/api.ts',
                relatedFiles: ['src/service.ts'],
                classes: [
                    'authz',
                    'injection',
                    'misconfiguration',
                    'resource_exhaustion',
                ],
                priority: 95,
            }),
        );
        expect(units.map((u) => u.file)).not.toContain('src/ghost.ts');
        // The heuristic fills the rest, below the planned units.
        expect(units[1]).toEqual(
            expect.objectContaining({ file: 'src/util.ts', classes: ['ssrf'] }),
        );
        expect(units[1].priority).toBeLessThanOrEqual(10);
    });

    it('fills the room the plan left in risk order, not by file name', () => {
        const ranked = rankCandidates(
            surface({
                'src/a-internal.ts': {
                    entryPoints: 0,
                    authChecks: 0,
                    sinks: 1,
                    classes: ['ssrf'],
                },
                'src/z-public.ts': {
                    entryPoints: 3,
                    authChecks: 0,
                    sinks: 3,
                    classes: ['injection'],
                },
            }),
        );

        const units = mergeMapPlan({
            plan: [],
            candidates: ranked,
            existingFiles: new Set(['src/a-internal.ts', 'src/z-public.ts']),
            maxUnits: 10,
        });

        expect(units.map((u) => u.file)).toEqual([
            'src/z-public.ts',
            'src/a-internal.ts',
        ]);
    });

    it('never drops a class the pattern scan saw on a file the planner kept', () => {
        const units = mergeMapPlan({
            // The planner kept the file but only asked for SSRF.
            plan: [{ file: 'src/api.ts', classes: ['ssrf'], priority: 90 }],
            candidates,
            existingFiles: existing,
            maxUnits: 1,
        });

        expect(units[0].classes).toEqual([
            'authz',
            'injection',
            'ssrf',
            'misconfiguration',
            'resource_exhaustion',
        ]);
    });

    it('takes the planner classes on a file the pattern scan saw nothing in', () => {
        const withSource = rankCandidates(
            surface({}),
            Number.POSITIVE_INFINITY,
            ['app/models.py'],
        );
        expect(withSource[0].unknownClasses).toBe(true);

        const units = mergeMapPlan({
            plan: [
                {
                    file: 'app/models.py',
                    classes: ['data_exposure'],
                    priority: 40,
                },
            ],
            candidates: withSource,
            existingFiles: new Set(['app/models.py']),
            maxUnits: 1,
        });

        expect(units[0].classes).toEqual(['data_exposure']);
    });

    it('keeps every class on a file the pattern scan saw nothing in when the planner names none', () => {
        const withSource = rankCandidates(
            surface({}),
            Number.POSITIVE_INFINITY,
            ['app/models.py'],
        );
        const units = mergeMapPlan({
            plan: [
                {
                    file: 'app/models.py',
                    classes: ['not-a-class'],
                    priority: 40,
                },
            ],
            candidates: withSource,
            existingFiles: new Set(['app/models.py']),
            maxUnits: 1,
        });

        expect(units[0].classes).toHaveLength(7);
    });

    it('lets the planner add a file the pattern scan missed, and says so', () => {
        const units = mergeMapPlan({
            plan: [
                {
                    file: 'src/db/helper.ts',
                    classes: ['injection'],
                    priority: 70,
                    reason: 'raw query helper every service calls',
                },
            ],
            candidates,
            existingFiles: existing,
            maxUnits: 1,
        });

        expect(units).toHaveLength(1);
        expect(units[0].reasons[0]).toMatch(/missed/);
    });

    it('never returns more units than asked', () => {
        expect(
            mergeMapPlan({
                plan: [],
                candidates,
                existingFiles: existing,
                maxUnits: 1,
            }),
        ).toHaveLength(1);
    });
});

describe('heuristicUnits', () => {
    it('gives each unit a stable id and the file language', () => {
        const [unit] = heuristicUnits(
            rankCandidates(
                surface({
                    'app/views.py': {
                        entryPoints: 1,
                        authChecks: 0,
                        sinks: 1,
                        classes: ['injection'],
                    },
                }),
            ),
            5,
        );
        expect(unit.id).toBe(unitId('app/views.py'));
        expect(unit.language).toBe('python');
    });
});

describe('languageOf', () => {
    it.each([
        ['a.tsx', 'typescript'],
        ['a.mjs', 'typescript'],
        ['a.go', 'go'],
        ['a.kt', 'kotlin'],
        ['a.ex', 'elixir'],
        ['Makefile', 'unknown'],
    ])('%s is %s', (file, language) => {
        expect(languageOf(file)).toBe(language);
    });
});

describe('rankCandidates: the plan sees every candidate it can hold', () => {
    it('cuts at the limit it is given, and nowhere below it', () => {
        const files = Object.fromEntries(
            Array.from({ length: 450 }, (_, i) => [
                `src/f${String(i).padStart(3, '0')}.ts`,
                {
                    entryPoints: 0,
                    authChecks: 0,
                    sinks: 1,
                    classes: ['injection'],
                },
            ]),
        );

        expect(rankCandidates(surface(files as any))).toHaveLength(450);
        expect(rankCandidates(surface(files as any), 400)).toHaveLength(400);
    });
});

describe('withRevisits', () => {
    const unit = (file: string, classes: string[]) =>
        ({
            id: file,
            file,
            relatedFiles: [],
            language: 'typescript',
            classes,
            priority: 50,
            reasons: [],
        }) as any;

    it("reads again every open finding's file for its class, signal or not", () => {
        const units = withRevisits(
            [unit('src/api.ts', ['injection'])],
            [
                { filePath: 'src/api.ts', vulnerabilityClass: 'authz' },
                // The fix removed the only signal: nothing else plans it.
                { filePath: './src/orders.ts', vulnerabilityClass: 'authz' },
                // Deleted: the scan resolves it as gone instead.
                { filePath: 'src/gone.ts', vulnerabilityClass: 'ssrf' },
            ],
            new Set(['src/api.ts', 'src/orders.ts']),
        );

        expect(units.map((u) => [u.file, u.classes])).toEqual([
            ['src/api.ts', ['authz', 'injection']],
            ['src/orders.ts', ['authz']],
        ]);
    });

    it('keeps a finished unit as it is, its missing classes in a unit of their own', () => {
        const done = unit('src/api.ts', ['injection']);
        const units = withRevisits(
            [done],
            [
                { filePath: 'src/api.ts', vulnerabilityClass: 'authz' },
                { filePath: 'src/api.ts', vulnerabilityClass: 'injection' },
            ],
            new Set(['src/api.ts']),
            new Set([done.id]),
        );

        expect(units[0]).toBe(done);
        expect(units.slice(1).map((u) => [u.file, u.classes])).toEqual([
            ['src/api.ts', ['authz']],
        ]);
        expect(units[1].id).not.toBe(done.id);
    });

    it('adds the class a plan carried on twice still lacks, beside its earlier revisit of the file', () => {
        const done = unit('src/api.ts', ['injection']);
        // The first carry-on read authz again in an area of its own.
        const first = withRevisits(
            [done],
            [{ filePath: 'src/api.ts', vulnerabilityClass: 'authz' }],
            new Set(['src/api.ts']),
            new Set([done.id]),
        );
        const second = withRevisits(
            first,
            [
                { filePath: 'src/api.ts', vulnerabilityClass: 'authz' },
                { filePath: 'src/api.ts', vulnerabilityClass: 'ssrf' },
            ],
            new Set(['src/api.ts']),
            new Set(first.map((u) => u.id)),
        );

        expect(second.map((u) => u.classes)).toEqual([
            ['injection'],
            ['authz'],
            ['ssrf'],
        ]);
        expect(new Set(second.map((u) => u.id)).size).toBe(3);
    });

    it('never adds to an unfinished unit a class another unit of the file reads', () => {
        const done = unit('src/api.ts', ['authz', 'injection']);
        const pending = { ...unit('src/api.ts', ['ssrf']), id: 'revisit' };

        const units = withRevisits(
            [done, pending],
            [{ filePath: 'src/api.ts', vulnerabilityClass: 'authz' }],
            new Set(['src/api.ts']),
            new Set([done.id]),
        );

        expect(units.map((u) => [u.id, u.classes])).toEqual([
            [done.id, ['authz', 'injection']],
            ['revisit', ['ssrf']],
        ]);
    });

    it('returns a unit that already covers its open findings untouched', () => {
        const covered = unit('src/api.ts', ['authz']);

        const units = withRevisits(
            [covered],
            [{ filePath: 'src/api.ts', vulnerabilityClass: 'authz' }],
            new Set(['src/api.ts']),
        );

        expect(units).toEqual([covered]);
        expect(units[0]).toBe(covered);
    });
});

describe('tooling goes after the production code', () => {
    const file = (entryPoints: number, sinks = 0) => ({
        entryPoints,
        authChecks: 0,
        sinks,
        classes: sinks ? (['injection'] as const).slice() : [],
    });
    // As production saw it: dev scripts and mocks with many entry points and
    // no auth check outranked the app's routes.
    const surface: SurfaceMap = {
        languages: ['typescript'],
        hits: [],
        files: {
            'scripts/selfhosted/provision.ts': file(10, 8),
            'src/mocks/handlers.ts': file(0, 34),
            '.claude/skills/run-staging/drive.mjs': file(5, 5),
            'src/orders/orders.controller.ts': file(1),
        },
        errors: [],
    } as any;

    it('ranks every production candidate before any tooling one', () => {
        const ranked = rankCandidates(surface).map((c) => c.file);
        expect(ranked[0]).toBe('src/orders/orders.controller.ts');
        expect(ranked).toHaveLength(4);
    });

    it("runs the planner's tooling units after its production ones", () => {
        const units = mergeMapPlan({
            plan: [
                { file: 'scripts/selfhosted/provision.ts', priority: 100 },
                { file: 'src/orders/orders.controller.ts', priority: 40 },
            ],
            candidates: rankCandidates(surface),
            existingFiles: new Set(Object.keys(surface.files)),
            maxUnits: 10,
        });
        expect(units.map((u) => u.file)).toEqual([
            'src/orders/orders.controller.ts',
            'scripts/selfhosted/provision.ts',
            '.claude/skills/run-staging/drive.mjs',
            'src/mocks/handlers.ts',
        ]);
    });

    it('keeps production files the planner listed after tooling that fills the limit', () => {
        const units = mergeMapPlan({
            plan: [
                { file: 'scripts/selfhosted/provision.ts', priority: 100 },
                { file: 'src/mocks/handlers.ts', priority: 100 },
                { file: 'src/orders/orders.controller.ts', priority: 40 },
            ],
            candidates: rankCandidates(surface),
            existingFiles: new Set(Object.keys(surface.files)),
            maxUnits: 2,
        });
        expect(units.map((u) => u.file)).toEqual([
            'src/orders/orders.controller.ts',
            'scripts/selfhosted/provision.ts',
        ]);
    });

    it('keeps routes and agent tools under tools/ or dev/ ahead of root scripts', () => {
        const ranked = rankCandidates({
            languages: ['typescript'],
            hits: [],
            files: {
                'scripts/deploy.sh': file(10, 8),
                'app/api/tools/route.ts': file(1),
                'src/app/api/dev/login/route.ts': file(1),
                'libs/mcp-server/tools/kodyRules.tools.ts': file(1),
            },
            errors: [],
        } as any).map((c) => c.file);
        expect(ranked.at(-1)).toBe('scripts/deploy.sh');
        expect(ranked).toHaveLength(4);
    });

    it('treats tools/, dev/ and examples/ as tooling only at the root', () => {
        expect(isNonProductionPath('tools/release.ts')).toBe(true);
        expect(isNonProductionPath('examples/basic/server.ts')).toBe(true);
        expect(isNonProductionPath('src/agent/tools/run-shell.ts')).toBe(false);
        expect(isNonProductionPath('apps/web/src/app/api/dev/route.ts')).toBe(
            false,
        );
        expect(isNonProductionPath('apps/api/deploy.sh')).toBe(true);
        expect(isNonProductionPath('././scripts/release.ts')).toBe(true);
        expect(isNonProductionPath('scripts//release.ts')).toBe(true);
    });

    it('reads app paths that only look like tooling as production', () => {
        expect(isNonProductionPath('src/orders/orders.controller.ts')).toBe(
            false,
        );
        expect(isNonProductionPath('apps/api/src/controllers/auth.ts')).toBe(
            false,
        );
        expect(isNonProductionPath('src/mocks/handlers.ts')).toBe(true);
        expect(isNonProductionPath('evals/pr-risk/run.js')).toBe(true);
    });
});

describe('leadUnits', () => {
    const unit = (
        n: number | string,
        over: Partial<ScanUnit> = {},
    ): ScanUnit => ({
        id: `u${n}`,
        file: `src/f${n}.ts`,
        relatedFiles: [],
        language: 'typescript',
        classes: ['authz'],
        priority: 50,
        reasons: ['a route'],
        ...over,
    });
    const files = new Set([
        ...Array.from({ length: 80 }, (_, n) => `src/f${n}.ts`),
        'src/f1.spec.ts',
        '.env',
    ]);
    const lead = (file: string, vulnClass: any = 'ssrf') => ({
        file,
        vulnClass,
        why: 'fetches a caller URL',
    });
    const plan = (n: number) => Array.from({ length: n }, (_, i) => unit(i));

    it('opens one class of one file, tied to where it came from', () => {
        const units = plan(10);
        expect(
            leadUnits({
                units,
                from: units[0],
                leads: [lead('src/f70.ts')],
                files,
            }),
        ).toMatchObject([
            {
                file: 'src/f70.ts',
                relatedFiles: ['src/f0.ts'],
                classes: ['ssrf'],
                priority: 50,
                reasons: [LEAD_REASON, 'fetches a caller URL'],
            },
        ]);
    });

    it.each([
        ['a file that is not there', lead('src/nope.ts')],
        ['a way out of the repository', lead('../../etc/passwd')],
        ['a credential file', lead('.env')],
        ['a test', lead('src/f1.spec.ts')],
        ['what an area already reads', lead('src/f3.ts', 'authz')],
        [
            'a class the scan does not plan for',
            lead('src/f70.ts', 'rule_abuse'),
        ],
        ['what an earlier scan still covers', lead('src/f60.ts')],
    ])('opens nothing for %s', (_, l) => {
        const units = plan(10);
        const held = new Map([['src/f60.ts', new Set(['ssrf' as const])]]);
        expect(
            leadUnits({ units, from: units[0], leads: [l], files, held }),
        ).toEqual([]);
    });

    it('holds one in ten of the plan, five at most, across a scan carried on', () => {
        const leads = [70, 71, 72, 73, 74, 75].map((n) => lead(`src/f${n}.ts`));
        const small = plan(5);
        const once = leadUnits({ units: small, from: small[0], leads, files });
        expect(once).toHaveLength(1);
        // What is stored and read back still counts.
        const stored = JSON.parse(JSON.stringify([...small, ...once]));
        expect(
            leadUnits({ units: stored, from: small[1], leads, files }),
        ).toEqual([]);
        const big = plan(60);
        expect(
            leadUnits({ units: big, from: big[0], leads, files }),
        ).toHaveLength(5);
    });

    it('follows a trail one step: an area a lead opened opens no other', () => {
        const units = plan(30);
        const [opened] = leadUnits({
            units,
            from: units[0],
            leads: [lead('src/f70.ts')],
            files,
        });
        expect(
            leadUnits({
                units: [...units, opened],
                from: opened,
                leads: [lead('src/f71.ts')],
                files,
            }),
        ).toEqual([]);
    });
});
