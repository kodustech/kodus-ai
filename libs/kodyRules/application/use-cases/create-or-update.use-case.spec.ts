import { CreateOrUpdateKodyRulesUseCase } from './create-or-update.use-case';

/**
 * Deterministic-logic tests for CreateOrUpdateKodyRulesUseCase.
 *
 * The methods under test are pure and side-effect free, so the class is
 * constructed with inert stub dependencies ({} as any) — none of them are
 * touched by getInheritanceOnlyToggledIds / isInternalSyncActor.
 * Private methods are reached via (instance as any).
 */
function makeUseCase(): CreateOrUpdateKodyRulesUseCase {
    return new CreateOrUpdateKodyRulesUseCase(
        {} as any, // kodyRulesService
        {} as any, // contextResolutionService
        {} as any, // authorizationService
        {} as any, // contextReferenceDetectionService
        {} as any, // centralizedConfigPrService
        {} as any, // permissionValidationService
        {} as any, // detectorCompiler
        {} as any, // telemetry
    );
}

const toggle = (
    useCase: CreateOrUpdateKodyRulesUseCase,
    existing: any,
    incoming: any,
) =>
    (useCase as any).getInheritanceOnlyToggledIds(existing, incoming) as
        string[] | null;

describe('CreateOrUpdateKodyRulesUseCase — getInheritanceOnlyToggledIds', () => {
    let useCase: CreateOrUpdateKodyRulesUseCase;
    beforeEach(() => {
        useCase = makeUseCase();
    });

    it('returns null when a non-ignored content key differs', () => {
        const existing = { title: 'old' };
        const incoming = { title: 'new' } as any;
        expect(toggle(useCase, existing, incoming)).toBeNull();
    });

    it('ignores uuid/teamId/createdAt/updatedAt when diffing content', () => {
        // Every ignored key differs, yet there is a real inheritance toggle.
        // If any of these keys were treated as content, the result would be
        // null instead of the toggled id.
        const existing = {
            uuid: 'old-uuid',
            teamId: 'team-a',
            createdAt: '2020-01-01',
            updatedAt: '2020-01-01',
            inheritance: { inheritable: true, exclude: [], include: [] },
        };
        const incoming = {
            uuid: 'new-uuid',
            teamId: 'team-b',
            createdAt: '2021-01-01',
            updatedAt: '2021-01-01',
            inheritance: { inheritable: true, exclude: ['r1'], include: [] },
        } as any;
        expect(toggle(useCase, existing, incoming)).toEqual(['r1']);
    });

    it('does not treat the inheritance key itself as a content change', () => {
        // inheritance changes but is diffed separately, so it must be skipped
        // in the content loop (otherwise this would short-circuit to null).
        const existing = {
            inheritance: { inheritable: true, exclude: [], include: [] },
        };
        const incoming = {
            inheritance: { inheritable: true, exclude: ['r9'], include: [] },
        } as any;
        expect(toggle(useCase, existing, incoming)).toEqual(['r9']);
    });

    it('treats undefined and null content values as equal (?? null normalization)', () => {
        // incoming.foo is explicitly undefined, existing.foo is null.
        // Without the `?? null` fallback, JSON.stringify(undefined) === undefined
        // would differ from "null" and force a null return.
        const existing: any = {
            foo: null,
            inheritance: { inheritable: true, exclude: [], include: [] },
        };
        const incoming: any = {
            foo: undefined,
            inheritance: { inheritable: true, exclude: ['r2'], include: [] },
        };
        expect(toggle(useCase, existing, incoming)).toEqual(['r2']);
    });

    it('returns null when inheritable flips true -> false even with a list toggle', () => {
        const existing = {
            inheritance: { inheritable: true, exclude: [], include: [] },
        };
        const incoming = {
            inheritance: { inheritable: false, exclude: ['r1'], include: [] },
        } as any;
        expect(toggle(useCase, existing, incoming)).toBeNull();
    });

    it('treats missing inheritable as true (?? true default)', () => {
        // existing has no inheritable (defaults true), incoming inheritable true.
        // They must be considered equal so the list toggle is returned.
        const existing = { inheritance: { exclude: [], include: [] } };
        const incoming = {
            inheritance: { inheritable: true, exclude: ['r3'], include: [] },
        } as any;
        expect(toggle(useCase, existing, incoming)).toEqual(['r3']);
    });

    it('defaults absent inheritance on both sides to inheritable=true/empty lists', () => {
        // Neither side has an inheritance block and nothing else changed:
        // no toggle -> null.
        const existing = {};
        const incoming = {} as any;
        expect(toggle(useCase, existing, incoming)).toBeNull();
    });

    it('computes the exact symmetric diff of exclude, preserving order (a-only then b-only)', () => {
        const existing = {
            inheritance: {
                inheritable: true,
                exclude: ['a', 'b'],
                include: [],
            },
        };
        const incoming = {
            inheritance: {
                inheritable: true,
                exclude: ['b', 'c'],
                include: [],
            },
        } as any;
        // 'a' only in existing, 'c' only in incoming, 'b' in both -> dropped.
        expect(toggle(useCase, existing, incoming)).toEqual(['a', 'c']);
    });

    it('combines exclude and include diffs and dedups shared ids (first-wins)', () => {
        const existing = {
            inheritance: { inheritable: true, exclude: [], include: [] },
        };
        const incoming = {
            inheritance: { inheritable: true, exclude: ['x'], include: ['x'] },
        } as any;
        // 'x' appears in both the exclude diff and the include diff -> once.
        expect(toggle(useCase, existing, incoming)).toEqual(['x']);
    });

    it('orders exclude diffs before include diffs', () => {
        const existing = {
            inheritance: { inheritable: true, exclude: [], include: [] },
        };
        const incoming = {
            inheritance: {
                inheritable: true,
                exclude: ['ex'],
                include: ['inc'],
            },
        } as any;
        expect(toggle(useCase, existing, incoming)).toEqual(['ex', 'inc']);
    });

    it('returns null when inheritance lists are identical (empty diff)', () => {
        const existing = {
            inheritance: {
                inheritable: true,
                exclude: ['same'],
                include: ['keep'],
            },
        };
        const incoming = {
            inheritance: {
                inheritable: true,
                exclude: ['same'],
                include: ['keep'],
            },
        } as any;
        expect(toggle(useCase, existing, incoming)).toBeNull();
    });

    it('returns null when a content change coexists with a list toggle (content wins)', () => {
        const existing = {
            title: 'old',
            inheritance: { inheritable: true, exclude: [], include: [] },
        };
        const incoming = {
            title: 'new',
            inheritance: { inheritable: true, exclude: ['r1'], include: [] },
        } as any;
        expect(toggle(useCase, existing, incoming)).toBeNull();
    });
});

describe('CreateOrUpdateKodyRulesUseCase — isInternalSyncActor', () => {
    let useCase: CreateOrUpdateKodyRulesUseCase;
    const call = (userInfo: any) =>
        (useCase as any).isInternalSyncActor(userInfo) as boolean;
    beforeEach(() => {
        useCase = makeUseCase();
    });

    it('is true only for userId "kody" and email "kody@kodus.io"', () => {
        expect(call({ userId: 'kody', userEmail: 'kody@kodus.io' })).toBe(true);
    });

    it('is false when userId differs (kody-system is not the sync actor)', () => {
        expect(
            call({ userId: 'kody-system', userEmail: 'kody@kodus.io' }),
        ).toBe(false);
    });

    it('is false when the email differs', () => {
        expect(call({ userId: 'kody', userEmail: 'someone@kodus.io' })).toBe(
            false,
        );
    });
});

describe('CreateOrUpdateKodyRulesUseCase — detector compile on save', () => {
    it('does not load a rule when the scheduler lacks a tenant', async () => {
        const useCase = makeUseCase();
        const findById = jest.fn();
        (useCase as any).kodyRulesService.findById = findById;
        await useCase.scheduleDetectorCompile('', 'r');
        expect(findById).not.toHaveBeenCalled();
    });
    it('keeps rule content and provider details out of save failure diagnostics', async () => {
        const canary = 'SYNTHETIC_SAVE_CONTENT_CANARY';
        class MongoServerError extends Error {
            code = 11000;
        }
        const failure = new MongoServerError(canary);
        const useCase = makeUseCase();
        (useCase as any).kodyRulesService.createOrUpdate = jest
            .fn()
            .mockRejectedValue(failure);
        const log = jest
            .spyOn((useCase as any).logger, 'error')
            .mockImplementation(() => undefined);
        try {
            await expect(
                useCase.execute(
                    {
                        uuid: 'r',
                        rule: canary,
                        examples: [{ snippet: canary, isCorrect: false }],
                    } as any,
                    'org',
                    { userId: 'kody', userEmail: 'kody@kodus.io' },
                ),
            ).rejects.toBe(failure);
            expect(log.mock.calls).toStrictEqual([
                [
                    {
                        message: 'Could not create or update Kody rules',
                        context: CreateOrUpdateKodyRulesUseCase.name,
                        serviceName: 'CreateOrUpdateKodyRulesUseCase',
                        metadata: {
                            organizationId: 'org',
                            ruleId: 'r',
                            errorType: 'MongoServerError',
                            errorCode: 11000,
                        },
                    },
                ],
            ]);
        } finally {
            log.mockRestore();
        }
    });

    it('logs only identifiers and the error class if the compiler rejects with free-form content', async () => {
        const canary = 'SYNTHETIC_COMPILER_ERROR_CANARY';
        const useCase = makeUseCase();
        const stored = { uuid: 'r', repositoryId: 'repo', rule: 'Rule' };
        (useCase as any).kodyRulesService.findById = jest
            .fn()
            .mockResolvedValue(stored);
        (useCase as any).detectorCompiler.compileAndSave = jest
            .fn()
            .mockRejectedValue(
                Object.assign(new Error(canary), {
                    name: canary,
                    code: 4242,
                }),
            );
        const log = jest
            .spyOn((useCase as any).logger, 'error')
            .mockImplementation(() => undefined);
        try {
            await useCase.scheduleDetectorCompile('org', 'r');
            expect(log.mock.calls).toStrictEqual([
                [
                    {
                        message: 'Background detector compile failed',
                        context: CreateOrUpdateKodyRulesUseCase.name,
                        metadata: {
                            organizationId: 'org',
                            ruleId: 'r',
                            errorType: 'Error',
                        },
                    },
                ],
            ]);
        } finally {
            log.mockRestore();
        }
    });

    it('omits an unlisted error class and code from compile failure diagnostics', async () => {
        class SYNTHETIC_CLASS_CANARY extends Error {
            code = 'ECANARY';
        }
        const useCase = makeUseCase();
        (useCase as any).kodyRulesService.findById = jest
            .fn()
            .mockResolvedValue({ uuid: 'r', repositoryId: 'repo', rule: 'R' });
        (useCase as any).detectorCompiler.compileAndSave = jest
            .fn()
            .mockRejectedValue(new SYNTHETIC_CLASS_CANARY('x'));
        const log = jest
            .spyOn((useCase as any).logger, 'error')
            .mockImplementation(() => undefined);
        try {
            await useCase.scheduleDetectorCompile('org', 'r');
            expect((log.mock.calls[0][0] as any).metadata).toStrictEqual({
                organizationId: 'org',
                ruleId: 'r',
            });
        } finally {
            log.mockRestore();
        }
    });

    it('passes the stored compileAttempt and contextNeed to compileAndSave so unchanged rules are skipped', async () => {
        const compileAttempt = {
            sourceHash: 'hash-1',
            attemptedAt: new Date('2026-01-01'),
            declineReason: 'not mechanical',
        };
        const contextNeed = { need: 'none', promptVersion: 1 };
        const stored = {
            uuid: 'rule-1',
            rule: 'r',
            repositoryId: 'repo-1',
            detector: undefined,
            compileAttempt,
            contextNeed,
        };
        const compileAndSave = jest.fn().mockResolvedValue({});
        const findById = jest.fn().mockResolvedValue(stored);
        const useCase = new CreateOrUpdateKodyRulesUseCase(
            {
                createOrUpdate: jest.fn().mockResolvedValue(stored),
                findById,
            } as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            { compileAndSave } as any,
            { kodyRuleChanged: jest.fn() } as any,
        );

        const schedule = jest.spyOn(useCase, 'scheduleDetectorCompile');
        await useCase.execute(
            {
                uuid: 'rule-1',
                title: 't',
                rule: 'SYNTHETIC_CLI_RULE_CONTENT_CANARY',
                repositoryId: 'repo-1',
            } as any,
            'org-1',
            { userId: 'kody', userEmail: 'kody@kodus.io' },
        );

        expect(schedule).not.toHaveBeenCalled();
        expect(findById).not.toHaveBeenCalled();
        expect(compileAndSave.mock.calls).toStrictEqual([
            [{ organizationId: 'org-1', teamId: undefined }, 'rule-1', stored],
        ]);
    });
});

describe('CreateOrUpdateKodyRulesUseCase — the repositories an update is authorized on', () => {
    const scopeOf = (stored: any, incoming: any) => {
        const useCase = new CreateOrUpdateKodyRulesUseCase(
            { findById: jest.fn().mockResolvedValue(stored) } as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
        );
        return (useCase as any).resolveAuthorizationRepoIds(
            incoming,
            'org-1',
        ) as Promise<string[] | undefined>;
    };
    const inheritance = (exclude: string[]) => ({
        inheritable: true,
        exclude,
        include: [],
    });

    it('asks only for the toggled repository when a global rule is switched off for it', async () => {
        await expect(
            scopeOf(
                { repositoryId: 'global', inheritance: inheritance([]) },
                { uuid: 'rule-1', inheritance: inheritance(['repo-a']) },
            ),
        ).resolves.toEqual(['repo-a']);
    });

    it("asks for the rule's own repository when a rule kept in a repository is toggled", async () => {
        await expect(
            scopeOf(
                { repositoryId: 'repo-b', inheritance: inheritance([]) },
                { uuid: 'rule-1', inheritance: inheritance(['repo-a']) },
            ),
        ).resolves.toEqual(['repo-b']);
    });

    it("asks for the rule's own repository when one of its directories is toggled", async () => {
        await expect(
            scopeOf(
                { repositoryId: 'repo-b', inheritance: inheritance(['dir-1']) },
                { uuid: 'rule-1', inheritance: inheritance([]) },
            ),
        ).resolves.toEqual(['repo-b']);
    });

    it('asks for the stored and the named repository when anything else changes', async () => {
        const scope = await scopeOf(
            { repositoryId: 'repo-b', title: 'old' },
            { uuid: 'rule-1', title: 'new', repositoryId: 'repo-a' },
        );
        expect(scope?.sort()).toEqual(['repo-a', 'repo-b']);
    });
});
