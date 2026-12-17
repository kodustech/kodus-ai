import {
    KodyRulesStatus,
    KodyRulesType,
    KodyRulesOrigin,
} from '@libs/kodyRules/domain/interfaces/kodyRules.interface';

// EE services pull `@libs/ee/configs/environment`, which is gitignored (copied
// from environment.dev.ts for local builds) — mock it so the suite runs anywhere.
jest.mock('@libs/ee/configs/environment', () => ({
    environment: { API_CLOUD_MODE: false, API_DEVELOPMENT_MODE: false },
}));

// The LLM.run boundary is THE seam under contract test here. Fully replace the
// module so the spec never drags in the AI SDK / structured-review-call graph,
// and so every test controls exactly what the model layer hands back.
jest.mock('@libs/llm/llm', () => ({ LLM: { run: jest.fn() } }));

import { KodyRulesService } from './kodyRules.service';
import { LLM } from '@libs/llm/llm';
import { LLM_TASK } from '@libs/llm/byok-config';
import { kodyRulesRecommendationSchema } from '@libs/common/utils/prompts/kodyRulesRecommendation';
import {
    kodyMemoryResolutionSchema,
    prompt_kodyMemoryResolution_system,
} from '@libs/common/utils/prompts/kodyMemoryResolution';

const llmRun = LLM.run as unknown as jest.Mock;

/**
 * syncRulesWithPlanLimit is the plan-limit enforcement gate for Kody Rules — the
 * billing-critical decision that pauses a FREE org's rules past the ceiling and
 * un-pauses a paid org's plan-locked rules. A regression either lets a FREE org
 * run unlimited rules (revenue leak) or silently drops a paying customer's rules.
 * The repo/license deps are stubbed; these pin the decision, not the I/O.
 */
describe('KodyRulesService.syncRulesWithPlanLimit — plan-limit enforcement', () => {
    const ORG = { organizationId: 'org-1', teamId: 'team-1' } as any;
    const MAX = 10;

    let repo: {
        findByOrganizationId: jest.Mock;
        updateRulesFields: jest.Mock;
    };
    let permission: { shouldLimitResources: jest.Mock };
    let autoPauses: { recordResume: jest.Mock };
    let svc: KodyRulesService;

    const entityOf = (rules: any[]) => ({
        uuid: 'doc-1',
        toObject: () => ({ rules }),
    });

    const rule = (i: number, over: Record<string, unknown> = {}) => ({
        uuid: `r${i}`,
        status: KodyRulesStatus.ACTIVE,
        lockedByPlan: false,
        ...over,
    });

    // The per-rule changes the sync wrote, in its one round trip.
    const written = (): Array<{ ruleId: string; patch: any }> =>
        repo.updateRulesFields.mock.calls.flatMap(([, , changes]) => changes);

    beforeEach(() => {
        repo = {
            findByOrganizationId: jest.fn().mockResolvedValue(null),
            updateRulesFields: jest.fn().mockResolvedValue([]),
        };
        permission = { shouldLimitResources: jest.fn() };
        autoPauses = { recordResume: jest.fn().mockResolvedValue(false) };
        svc = new KodyRulesService(
            repo as any, // 1 kodyRulesRepository
            {} as any, // 2 eventEmitter
            {} as any, // 3 ruleLikeService
            {} as any, // 4 pullRequestsRepository
            { MAX_KODY_RULES: MAX } as any, // 5 kodyRulesValidationService
            {} as any, // 6 mcpManagerService
            {} as any, // 7 observabilityService
            permission as any, // 8 permissionValidationService
            {} as any, // 9 moduleRef
            {} as any, // 10 codeBaseConfigService
            undefined, // 11 kodyRuleSummaryService (optional)
            autoPauses as any, // 12 autoPauses (optional)
        );
        jest.spyOn((svc as any).logger, 'log').mockImplementation(() => {});
        jest.spyOn((svc as any).logger, 'error').mockImplementation(() => {});
    });

    it('returns null when there is no organization id', async () => {
        expect(await svc.syncRulesWithPlanLimit({} as any)).toBeNull();
    });

    it('returns the entity untouched (no writes) when it has no rules', async () => {
        const entity = entityOf([]);
        const out = await svc.syncRulesWithPlanLimit(ORG, {
            entity: entity as any,
            limited: true,
        });
        expect(out).toBe(entity);
        expect(repo.updateRulesFields).not.toHaveBeenCalled();
    });

    it('FREE plan: pauses ONLY the active rules beyond the 10-rule ceiling, locked by plan', async () => {
        const rules = Array.from({ length: 12 }, (_, i) => rule(i + 1));
        await svc.syncRulesWithPlanLimit(ORG, {
            entity: entityOf(rules) as any,
            limited: true,
        });

        // One round trip for the document, holding only #11 and #12.
        expect(repo.updateRulesFields).toHaveBeenCalledTimes(1);
        // The write is scoped to this organization: another org's id would
        // match no document and leave the rules past the ceiling.
        expect(repo.updateRulesFields.mock.calls[0][0]).toBe('org-1');
        expect(repo.updateRulesFields.mock.calls[0][1]).toBe('doc-1');
        expect(written().map((c) => c.ruleId)).toEqual(['r11', 'r12']);
        for (const change of written()) {
            expect(change.patch).toMatchObject({
                status: KodyRulesStatus.PAUSED,
                lockedByPlan: true,
            });
        }
    });

    it('FREE plan: exactly 10 active rules is within the ceiling — no changes', async () => {
        const entity = entityOf(
            Array.from({ length: MAX }, (_, i) => rule(i + 1)),
        );
        const out = await svc.syncRulesWithPlanLimit(ORG, {
            entity: entity as any,
            limited: true,
        });
        expect(repo.updateRulesFields).not.toHaveBeenCalled();
        expect(out).toBe(entity);
    });

    it('PAID plan: un-pauses plan-locked rules but leaves manually-paused ones alone', async () => {
        const rules = [
            rule(1, { status: KodyRulesStatus.PAUSED, lockedByPlan: true }), // plan-locked → unpause
            rule(2, { status: KodyRulesStatus.PAUSED, lockedByPlan: false }), // manual pause → leave
            rule(3), // active → leave
        ];
        await svc.syncRulesWithPlanLimit(ORG, {
            entity: entityOf(rules) as any,
            limited: false,
        });

        // Only the plan-locked one.
        expect(written()).toEqual([
            {
                ruleId: 'r1',
                patch: expect.objectContaining({
                    status: KodyRulesStatus.ACTIVE,
                    lockedByPlan: false,
                }),
            },
        ]);
    });

    // A locked rule is never judged, so its activity stamps freeze; without
    // a resume the next daily run would count the locked weeks as silence.
    describe('PAID plan: an unlock is a resume', () => {
        const unlockedAt = new Date('2026-12-15T10:00:00Z');
        const autoPause = {
            state: 'unused' as const,
            pausedAt: new Date('2026-11-01T06:00:00Z'),
            windowStart: new Date('2026-10-01T06:00:00Z'),
            windowEnd: new Date('2026-11-01T06:00:00Z'),
            triggers: 0,
            implemented: 0,
            rate: 0,
            thumbsUp: 0,
            thumbsDown: 0,
            digestedAt: null,
        };
        const locked = (over: Record<string, unknown> = {}) =>
            rule(1, {
                status: KodyRulesStatus.PAUSED,
                lockedByPlan: true,
                ...over,
            });

        beforeEach(() => jest.useFakeTimers({ now: unlockedAt }));
        afterEach(() => jest.useRealTimers());

        it('restarts the auto-pause window of an unlocked rule', async () => {
            await svc.syncRulesWithPlanLimit(ORG, {
                entity: entityOf([locked()]) as any,
                limited: false,
            });

            expect(written()[0].patch).toEqual(
                expect.objectContaining({
                    status: KodyRulesStatus.ACTIVE,
                    lockedByPlan: false,
                    resumedAt: unlockedAt,
                    autoPause: null,
                }),
            );
            // No auto-pause to close.
            expect(autoPauses.recordResume).not.toHaveBeenCalled();
        });

        // A resume the plan refused left the rule locked with its auto-pause.
        it('closes the auto-pause of a rule whose resume the plan had refused', async () => {
            await svc.syncRulesWithPlanLimit(ORG, {
                entity: entityOf([locked({ autoPause })]) as any,
                limited: false,
            });

            expect(written()[0].patch).toEqual(
                expect.objectContaining({
                    autoPause: null,
                    lastAutoPause: autoPause,
                }),
            );
            expect(autoPauses.recordResume).toHaveBeenCalledWith(
                expect.objectContaining({
                    organizationId: 'org-1',
                    ruleId: 'r1',
                    pausedAt: autoPause.pausedAt,
                    resumedAt: unlockedAt,
                    resumedBy: null,
                }),
            );
        });

        it('leaves the record open when the unlock was not written', async () => {
            repo.updateRulesFields.mockResolvedValue(['r1']);

            await svc.syncRulesWithPlanLimit(ORG, {
                entity: entityOf([locked({ autoPause })]) as any,
                limited: false,
            });

            expect(autoPauses.recordResume).not.toHaveBeenCalled();
        });

        it('a plan lock is not a resume', async () => {
            const rules = Array.from({ length: MAX + 1 }, (_, i) =>
                rule(i + 1),
            );

            await svc.syncRulesWithPlanLimit(ORG, {
                entity: entityOf(rules) as any,
                limited: true,
            });

            expect(written()[0].patch).not.toHaveProperty('resumedAt');
        });
    });

    it('falls back to shouldLimitResources when `limited` is not provided', async () => {
        permission.shouldLimitResources.mockResolvedValue(false);
        await svc.syncRulesWithPlanLimit(ORG, {
            entity: entityOf([
                rule(1, { status: KodyRulesStatus.PAUSED, lockedByPlan: true }),
            ]) as any,
        });
        expect(permission.shouldLimitResources).toHaveBeenCalled();
        expect(written()).toHaveLength(1); // paid → unpaused
    });

    it('loads the rules doc itself when the caller does not pass the entity', async () => {
        repo.findByOrganizationId.mockResolvedValue(
            entityOf([
                rule(1, { status: KodyRulesStatus.PAUSED, lockedByPlan: true }),
            ]),
        );
        await svc.syncRulesWithPlanLimit(ORG, { limited: false });
        expect(repo.findByOrganizationId).toHaveBeenCalledWith('org-1');
        expect(written()).toHaveLength(1);
    });

    it('is fail-safe when the limit check throws — returns the entity, changes nothing', async () => {
        permission.shouldLimitResources.mockRejectedValue(
            new Error('license service down'),
        );
        const entity = entityOf([rule(1)]);
        const out = await svc.syncRulesWithPlanLimit(ORG, {
            entity: entity as any,
        }); // no `limited` → forces the lookup that throws
        expect(out).toBe(entity);
        expect(repo.updateRulesFields).not.toHaveBeenCalled();
    });

    it('is fail-safe when a per-rule update rejects — it never throws, and logs the failure', async () => {
        repo.updateRulesFields.mockRejectedValue(
            new Error('mongo write failed'),
        );
        const rules = Array.from({ length: 12 }, (_, i) => rule(i + 1));
        // The failure is logged, not thrown: once, naming every rule the
        // write carried (rules 11 and 12 pass the 10-rule cap) and the error.
        await svc.syncRulesWithPlanLimit(ORG, {
            entity: entityOf(rules) as any,
            limited: true,
        });
        expect((svc as any).logger.error).toHaveBeenCalledTimes(1);
        expect((svc as any).logger.error).toHaveBeenCalledWith(
            expect.objectContaining({
                message: 'Failed per-rule updates in syncRulesWithPlanLimit',
                error: expect.objectContaining({
                    message: 'mongo write failed',
                }),
                metadata: expect.objectContaining({
                    ruleIds: ['r11', 'r12'],
                }),
            }),
        );
    });

    it('logs the rules whose patch the write reported as failed, once', async () => {
        repo.updateRulesFields.mockResolvedValue(['r12']);
        const rules = Array.from({ length: 12 }, (_, i) => rule(i + 1));
        await svc.syncRulesWithPlanLimit(ORG, {
            entity: entityOf(rules) as any,
            limited: true,
        });
        expect((svc as any).logger.error).toHaveBeenCalledTimes(1);
        expect((svc as any).logger.error).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: expect.objectContaining({ ruleIds: ['r12'] }),
            }),
        );
    });
});

describe('KodyRulesService.find — rules the plan limit paused', () => {
    const lockedDoc = (organizationId: string) => ({
        uuid: `doc-${organizationId}`,
        toObject: () => ({
            organizationId,
            rules: [
                {
                    uuid: 'r1',
                    status: KodyRulesStatus.PAUSED,
                    lockedByPlan: true,
                    severity: 'High',
                },
            ],
        }),
    });
    let repo: any;
    let svc: KodyRulesService;

    beforeEach(() => {
        repo = {
            find: jest.fn().mockResolvedValue([lockedDoc('org-1')]),
            findByOrganizationId: jest.fn(),
            updateRulesFields: jest.fn().mockResolvedValue([]),
        };
        svc = new KodyRulesService(
            repo,
            {} as any,
            {} as any,
            {} as any,
            { MAX_KODY_RULES: 10 } as any,
            {} as any,
            {} as any,
            // Limited plan: the locked rule stays locked.
            { shouldLimitResources: jest.fn().mockResolvedValue(true) } as any,
            {} as any,
            {} as any,
            undefined,
        );
        jest.spyOn((svc as any).logger, 'log').mockImplementation(() => {});
    });

    it('reads once when the plan keeps the rule locked', async () => {
        const result = await svc.find({ organizationId: 'org-1' } as any);

        expect(repo.find).toHaveBeenCalledTimes(1);
        expect(repo.findByOrganizationId).not.toHaveBeenCalled();
        expect(repo.updateRulesFields).not.toHaveBeenCalled();
        expect(result[0].rules[0].severity).toBe('high');
    });

    it('reads again when the plan sync changed a rule', async () => {
        (svc as any).permissionValidationService = {
            shouldLimitResources: jest.fn().mockResolvedValue(false),
        } as any;
        repo.findByOrganizationId.mockResolvedValue(lockedDoc('org-1'));

        await svc.find({ organizationId: 'org-1' } as any);

        expect(repo.updateRulesFields).toHaveBeenCalledTimes(1);
        expect(repo.find).toHaveBeenCalledTimes(2);
    });

    it('reads once when the find filtered rules and none is plan-locked', async () => {
        repo.find.mockResolvedValue([
            {
                uuid: 'doc-org-1',
                toObject: () => ({
                    organizationId: 'org-1',
                    rules: [{ uuid: 'r1', status: KodyRulesStatus.ACTIVE }],
                }),
            },
        ]);

        const result = await svc.find({
            organizationId: 'org-1',
            rules: [{ repositoryId: 'repo' }],
        } as any);

        expect(result[0].rules).toEqual([
            expect.objectContaining({
                uuid: 'r1',
                status: KodyRulesStatus.ACTIVE,
            }),
        ]);
        expect(repo.find).toHaveBeenCalledTimes(1);
        expect(repo.findByOrganizationId).not.toHaveBeenCalled();
    });

    it('lets the sync read the whole document when the find filtered rules', async () => {
        repo.findByOrganizationId.mockResolvedValue(lockedDoc('org-1'));

        await svc.find({
            organizationId: 'org-1',
            rules: [{ repositoryId: 'repo' }],
        } as any);

        // The filtered rules the caller asked for come from the org-scoped
        // find; only the plan sync reads the whole document.
        expect(repo.find).toHaveBeenCalledWith({
            organizationId: 'org-1',
            rules: [{ repositoryId: 'repo' }],
        });
        expect(repo.findByOrganizationId).toHaveBeenCalledWith('org-1');
    });

    it('reads again when the plan sync failed after it wrote', async () => {
        jest.spyOn((svc as any).logger, 'error').mockImplementation(() => {});
        (svc as any).permissionValidationService = {
            shouldLimitResources: jest.fn().mockResolvedValue(false),
        } as any;
        // The rules are written, then the sync's own re-read fails.
        repo.findByOrganizationId.mockRejectedValue(new Error('timeout'));
        // What the write left in storage: the rule reactivated.
        repo.find
            .mockResolvedValueOnce([lockedDoc('org-1')])
            .mockResolvedValueOnce([
                {
                    toObject: () => ({
                        organizationId: 'org-1',
                        rules: [
                            {
                                uuid: 'r1',
                                status: KodyRulesStatus.ACTIVE,
                                lockedByPlan: false,
                                severity: 'High',
                            },
                        ],
                    }),
                },
            ]);

        const result = await svc.find({ organizationId: 'org-1' } as any);

        expect(repo.updateRulesFields).toHaveBeenCalledTimes(1);
        // find() serves the stored rules, not the paused ones it read first.
        expect(result[0].rules[0]).toMatchObject({
            uuid: 'r1',
            status: KodyRulesStatus.ACTIVE,
            lockedByPlan: false,
        });
    });
});

describe('KodyRulesService.createOrUpdate — auto-pause bookkeeping', () => {
    const ORG = { organizationId: 'org-1', teamId: 'team-1' } as any;
    const SYSTEM = { userId: 'kody-system', userEmail: 'kody@kodus.io' };

    const autoPause = {
        state: 'ignored' as const,
        pausedAt: new Date('2026-10-01T06:00:00Z'),
        windowStart: new Date('2026-09-01T06:00:00Z'),
        windowEnd: new Date('2026-10-01T06:00:00Z'),
        triggers: 14,
        implemented: 2,
        rate: 0.14,
        thumbsUp: 0,
        thumbsDown: 1,
        digestedAt: null,
    };

    let repo: { findByOrganizationId: jest.Mock; updateRule: jest.Mock };
    let autoPauses: { recordResume: jest.Mock };
    let svc: KodyRulesService;

    const withRule = (over: Record<string, unknown>) => {
        const stored = {
            uuid: 'r1',
            title: 'Rule',
            rule: 'do the thing',
            repositoryId: 'repo-1',
            status: KodyRulesStatus.ACTIVE,
            ...over,
        };
        repo.findByOrganizationId.mockResolvedValue({
            uuid: 'doc-1',
            rules: [stored],
        });
        repo.updateRule.mockImplementation(
            async (_doc: string, _id: string, patch: any) => ({
                rules: [{ ...stored, ...patch }],
            }),
        );
        return stored;
    };

    const patchSent = () => repo.updateRule.mock.calls[0][2];

    beforeEach(() => {
        repo = {
            findByOrganizationId: jest.fn(),
            updateRule: jest.fn(),
        };
        autoPauses = { recordResume: jest.fn().mockResolvedValue(false) };
        svc = new KodyRulesService(
            repo as any,
            { emit: jest.fn() } as any,
            {} as any,
            {} as any,
            {
                MAX_KODY_RULES: 10,
                validateRulesLimit: jest.fn().mockResolvedValue(true),
            } as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            undefined,
            autoPauses as any,
        );
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it('resuming an auto-paused rule closes its history record, naming who resumed it', async () => {
        const resumedAt = new Date('2026-12-03T10:00:00Z');
        jest.useFakeTimers({ now: resumedAt });
        const stored = withRule({ status: KodyRulesStatus.PAUSED, autoPause });
        const admin = { userId: 'u-1', userEmail: 'admin@example.com' };

        await svc.createOrUpdate(
            ORG,
            { ...stored, status: KodyRulesStatus.ACTIVE } as any,
            admin,
        );

        // The whole record, so the resume can write it when the pause's own
        // write never landed.
        const { digestedAt: _digestedAt, ...decision } = autoPause;
        expect(autoPauses.recordResume).toHaveBeenCalledWith({
            ...decision,
            organizationId: 'org-1',
            ruleId: 'r1',
            ruleTitle: 'Rule',
            repositoryId: 'repo-1',
            directoryId: null,
            origin: null,
            resumedAt,
            resumedBy: admin,
        });
    });

    it('warns when the resume had to write the missing record of the pause', async () => {
        const warn = jest
            .spyOn((svc as any).logger, 'warn')
            .mockImplementation(() => {});
        autoPauses.recordResume.mockResolvedValue(true);
        const stored = withRule({ status: KodyRulesStatus.PAUSED, autoPause });

        await svc.createOrUpdate(
            ORG,
            { ...stored, status: KodyRulesStatus.ACTIVE } as any,
            SYSTEM,
        );

        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: expect.objectContaining({
                    organizationId: 'org-1',
                    ruleId: 'r1',
                    pausedAt: autoPause.pausedAt,
                }),
            }),
        );
    });

    it('stays quiet when the record of the pause was there to close', async () => {
        const warn = jest
            .spyOn((svc as any).logger, 'warn')
            .mockImplementation(() => {});
        autoPauses.recordResume.mockResolvedValue(false);
        const stored = withRule({ status: KodyRulesStatus.PAUSED, autoPause });

        await svc.createOrUpdate(
            ORG,
            { ...stored, status: KodyRulesStatus.ACTIVE } as any,
            SYSTEM,
        );

        expect(autoPauses.recordResume).toHaveBeenCalledTimes(1);
        expect(warn).not.toHaveBeenCalled();
    });

    it('a resume the plan limit refuses closes no history record', async () => {
        const stored = withRule({ status: KodyRulesStatus.PAUSED, autoPause });
        (svc as any).kodyRulesValidationService.validateRulesLimit = jest
            .fn()
            .mockResolvedValue(false);

        await svc.createOrUpdate(
            ORG,
            { ...stored, status: KodyRulesStatus.ACTIVE } as any,
            SYSTEM,
        );

        expect(autoPauses.recordResume).not.toHaveBeenCalled();
    });

    it('resuming a rule paused by hand closes no history record', async () => {
        const stored = withRule({
            status: KodyRulesStatus.PAUSED,
            lastAutoPause: autoPause,
        });

        await svc.createOrUpdate(
            ORG,
            { ...stored, status: KodyRulesStatus.ACTIVE } as any,
            SYSTEM,
        );

        expect(autoPauses.recordResume).not.toHaveBeenCalled();
    });

    // The MCP update tool reactivates through updateRuleWithLogging, not
    // createOrUpdate: it must resume the rule the same way.
    it('reactivating an auto-paused rule through the MCP update resumes it like the app does', async () => {
        const resumedAt = new Date('2026-12-03T10:00:00Z');
        jest.useFakeTimers({ now: resumedAt });
        withRule({ status: KodyRulesStatus.PAUSED, autoPause });
        const admin = { userId: 'u-1', userEmail: 'admin@example.com' };

        await svc.updateRuleWithLogging(
            ORG,
            { uuid: 'r1', status: KodyRulesStatus.ACTIVE } as any,
            admin,
        );

        expect(patchSent()).toEqual(
            expect.objectContaining({
                status: KodyRulesStatus.ACTIVE,
                resumedAt,
                autoPause: null,
                lastAutoPause: autoPause,
            }),
        );
        expect(autoPauses.recordResume).toHaveBeenCalledWith(
            expect.objectContaining({
                ruleId: 'r1',
                pausedAt: autoPause.pausedAt,
                resumedAt,
                resumedBy: admin,
            }),
        );
    });

    it('an MCP edit that keeps the rule paused leaves its auto-pause alone', async () => {
        withRule({ status: KodyRulesStatus.PAUSED, autoPause });

        await svc.updateRuleWithLogging(
            ORG,
            { uuid: 'r1', title: 'Renamed' } as any,
            SYSTEM,
        );

        expect(patchSent()).not.toHaveProperty('resumedAt');
        expect(patchSent()).not.toHaveProperty('autoPause');
        expect(autoPauses.recordResume).not.toHaveBeenCalled();
    });

    it('a failed history write does not fail the resume', async () => {
        jest.spyOn((svc as any).logger, 'error').mockImplementation(() => {});
        autoPauses.recordResume.mockRejectedValue(new Error('mongo down'));
        const stored = withRule({ status: KodyRulesStatus.PAUSED, autoPause });

        const saved = await svc.createOrUpdate(
            ORG,
            { ...stored, status: KodyRulesStatus.ACTIVE } as any,
            SYSTEM,
        );

        expect(saved.status).toBe(KodyRulesStatus.ACTIVE);
        expect((svc as any).logger.error).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: expect.objectContaining({
                    organizationId: 'org-1',
                    ruleId: 'r1',
                }),
            }),
        );
    });

    it('records the auto-pause and keeps it out of the plan lock', async () => {
        const stored = withRule({});

        await svc.createOrUpdate(
            ORG,
            { ...stored, status: KodyRulesStatus.PAUSED, autoPause } as any,
            SYSTEM,
        );

        expect(patchSent()).toEqual(
            expect.objectContaining({
                status: KodyRulesStatus.PAUSED,
                lockedByPlan: false,
                autoPause,
            }),
        );
    });

    it('resuming an auto-paused rule clears the pause, keeps it as the last one and stamps resumedAt', async () => {
        const stored = withRule({
            status: KodyRulesStatus.PAUSED,
            autoPause,
        });

        await svc.createOrUpdate(
            ORG,
            // The status endpoint hands back the whole stored rule, pause included.
            { ...stored, status: KodyRulesStatus.ACTIVE } as any,
            SYSTEM,
        );

        const patch = patchSent();
        expect(patch.status).toBe(KodyRulesStatus.ACTIVE);
        // `null`, not `undefined`: the repository skips undefined fields.
        expect(patch.autoPause).toBeNull();
        expect(patch.lastAutoPause).toEqual(autoPause);
        expect(patch.resumedAt).toBeInstanceOf(Date);
    });

    it('keeps the centralized source when the PR flow rewrites the centralized fields of the same file', async () => {
        const stored = withRule({
            centralizedConfig: {
                path: 'repo-1/.kody-rules/review/x.yml',
                status: 'synced',
                sourceRepositoryId: 'cfg-a',
                sourceConnectionId: 'gh-a',
            },
        });

        await svc.createOrUpdate(
            ORG,
            {
                ...stored,
                centralizedConfig: {
                    path: 'repo-1/.kody-rules/review/x.yml',
                    status: 'pending_delete',
                },
            } as any,
            SYSTEM,
        );

        expect(patchSent().centralizedConfig).toEqual({
            path: 'repo-1/.kody-rules/review/x.yml',
            status: 'pending_delete',
            sourceRepositoryId: 'cfg-a',
            sourceConnectionId: 'gh-a',
        });
    });

    it('a resume the plan limit refuses keeps the auto-pause and records no resume', async () => {
        const stored = withRule({
            status: KodyRulesStatus.PAUSED,
            autoPause,
        });
        (svc as any).kodyRulesValidationService.validateRulesLimit = jest
            .fn()
            .mockResolvedValue(false);

        const saved = await svc.createOrUpdate(
            ORG,
            { ...stored, status: KodyRulesStatus.ACTIVE } as any,
            SYSTEM,
        );

        expect(saved.status).toBe(KodyRulesStatus.PAUSED);
        expect(saved.lockedByPlan).toBe(true);
        expect(saved.autoPause).toEqual(autoPause);
        expect(saved.resumedAt).toBeUndefined();
    });

    it('resuming a rule paused by hand stamps resumedAt and leaves lastAutoPause alone', async () => {
        const resumedAt = new Date('2026-11-18T12:00:00Z');
        jest.useFakeTimers({ now: resumedAt });
        const previous = { ...autoPause, digestedAt: autoPause.windowEnd };
        const stored = withRule({
            status: KodyRulesStatus.PAUSED,
            lastAutoPause: previous,
        });

        const saved = await svc.createOrUpdate(
            ORG,
            { ...stored, status: KodyRulesStatus.ACTIVE } as any,
            SYSTEM,
        );

        expect(saved.resumedAt).toEqual(resumedAt);
        expect(saved.lastAutoPause).toEqual(previous);
    });

    it('an edit that does not change the status keeps the auto-pause', async () => {
        withRule({ status: KodyRulesStatus.PAUSED, autoPause });

        const saved = await svc.createOrUpdate(
            ORG,
            { uuid: 'r1', title: 'Renamed' } as any,
            SYSTEM,
        );

        expect(saved.autoPause).toEqual(autoPause);
        expect(saved.resumedAt).toBeUndefined();
    });
});

/* ===========================================================================
 * LLM.run I/O CONTRACT — the two structured-output boundaries in this service.
 *
 * B1  getRecommendedRulesBySuggestions  (kodyRules.service.ts:1638)
 *       schema D = { recommendations: [{ uuid, reason, relevanceScore }] }
 *       consumer: 1652-1664 — `!result?.recommendations → []`, else map uuids
 *       → filter the library; whole method wrapped in try/catch → [].
 *       Declared return type: LibraryKodyRule[]  (ALWAYS an array).
 *
 * B2  evaluateMemoryActionViaLLM  (kodyRules.service.ts:2132)  +
 *     resolveGeneratedMemoryAction consumer  (1987-2033)
 *       schema D = { action: 'create'|'skip'|'update', targetMemoryUuid?, ... }
 *       consumer: `!result?.action || 'create' → create`; skip/update require a
 *       matched memory; try/catch → documented safe default 'create'.
 *
 * Every matrix row (llm-io-contract-matrix.md, rows 1-42) is asserted below.
 * These pin the DETERMINISTIC layer only: request assembly, envelope handling,
 * fail-safe, and the guaranteed return shape — NOT model decision quality.
 * ======================================================================== */

// A real uuid from data/library-kody-rules.json so B1's uuid→library filter can
// actually resolve a rule on the happy path.
const REAL_LIBRARY_UUID = '9e7b6dc6-7b19-4e1f-9c71-2c9c1a3b1d00';

describe('KodyRulesService — LLM.run contract: getRecommendedRulesBySuggestions (B1)', () => {
    const ORG = { organizationId: 'org-1', teamId: 'team-1' } as any;
    const REPO = 'repo-1';

    let pullRequestsRepository: { findRecentByRepositoryId: jest.Mock };
    let permission: { resolveTaskSlot: jest.Mock };
    let svc: KodyRulesService;

    const suggestion = (over: Record<string, unknown> = {}) => ({
        label: 'l',
        severity: 'high',
        suggestionContent: 'avoid X',
        oneSentenceSummary: 's',
        ...over,
    });

    const prWith = (suggestions: any[]) => ({
        toObject: () => ({ files: [{ suggestions }] }),
    });

    const makeSvc = () => {
        const s = new KodyRulesService(
            {} as any, // 1 kodyRulesRepository
            {} as any, // 2 eventEmitter
            {} as any, // 3 ruleLikeService
            pullRequestsRepository as any, // 4 pullRequestsRepository
            {} as any, // 5 kodyRulesValidationService
            {} as any, // 6 mcpManagerService
            {} as any, // 7 observabilityService
            permission as any, // 8 permissionValidationService
            {} as any, // 9 moduleRef
            {} as any, // 10 codeBaseConfigService
            undefined, // 11 kodyRuleSummaryService
        );
        jest.spyOn((s as any).logger, 'log').mockImplementation(() => {});
        jest.spyOn((s as any).logger, 'error').mockImplementation(() => {});
        return s;
    };

    beforeEach(() => {
        jest.clearAllMocks();
        pullRequestsRepository = { findRecentByRepositoryId: jest.fn() };
        permission = {
            resolveTaskSlot: jest
                .fn()
                .mockResolvedValue({ provider: 'openai', model: 'gpt' }),
        };
        // Default: one PR carrying one suggestion so the method reaches LLM.run.
        pullRequestsRepository.findRecentByRepositoryId.mockResolvedValue([
            prWith([suggestion()]),
        ]);
        svc = makeSvc();
    });

    // ---- Request assembly + byokConfig threading (deterministic wiring) -----
    it('assembles the LLM.run request exactly: schema D, system, user, runName, org, byokConfig from resolveTaskSlot', async () => {
        llmRun.mockResolvedValue({ recommendations: [] });
        await svc.getRecommendedRulesBySuggestions(ORG, REPO, undefined);

        expect(permission.resolveTaskSlot).toHaveBeenCalledWith(
            ORG,
            LLM_TASK.ruleGeneration,
        );
        expect(llmRun).toHaveBeenCalledTimes(1);
        const req = llmRun.mock.calls[0][0];
        expect(req.schema).toBe(kodyRulesRecommendationSchema);
        expect(req.byokConfig).toEqual({ provider: 'openai', model: 'gpt' });
        expect(req.organizationId).toBe('org-1');
        expect(req.runName).toBe(
            'KodyRulesService::kodyRulesRecommendationFromSuggestions',
        );
        expect(typeof req.system).toBe('string');
        expect(req.system).toContain('Kody Rules');
        expect(req.user).toContain('avoid X'); // the suggestion content is in-prompt
        expect(req.attrs).toEqual(
            expect.objectContaining({ repositoryId: REPO, suggestionsCount: 1 }),
        );
    });

    it('threads byokConfig as undefined (managed default) when resolveTaskSlot returns null', async () => {
        permission.resolveTaskSlot.mockResolvedValue(null);
        llmRun.mockResolvedValue({ recommendations: [] });
        await svc.getRecommendedRulesBySuggestions(ORG, REPO);
        expect(llmRun.mock.calls[0][0].byokConfig).toBeUndefined();
    });

    // ============================ A. output-shape zoo ======================
    it('row 1 — exact D: recovers the payload and maps uuids to library rules', async () => {
        llmRun.mockResolvedValue({
            recommendations: [
                { uuid: REAL_LIBRARY_UUID, reason: 'r', relevanceScore: 8 },
            ],
        });
        const out = await svc.getRecommendedRulesBySuggestions(ORG, REPO);
        expect(Array.isArray(out)).toBe(true);
        expect(out.map((r) => r.uuid)).toContain(REAL_LIBRARY_UUID);
    });

    // row 2 — bare array of the inner items instead of {recommendations:[...]}.
    // Prod reads `result?.recommendations` (undefined here) and SILENTLY returns
    // [] — a real payload dropped with no signal (#1786 class). Correct behavior
    // is to recover it. Pinned as it.failing (green now, red on the fix).
    // Source: libs/ee/kodyRules/service/kodyRules.service.ts:1652.
    it.failing('row 2 — bare array: recovers the dropped payload', async () => {
        llmRun.mockResolvedValue([
            { uuid: REAL_LIBRARY_UUID, reason: 'r', relevanceScore: 8 },
        ]);
        const out = await svc.getRecommendedRulesBySuggestions(ORG, REPO);
        expect(out.length).toBeGreaterThan(0);
    });

    it('row 3 — single object where an array is expected: fail-safe to [] (never throws past the boundary)', async () => {
        // recommendations is an object, so `.length===0` is false and `.map`
        // throws — the outer try/catch converts it to the safe empty return.
        llmRun.mockResolvedValue({
            recommendations: { uuid: REAL_LIBRARY_UUID },
        });
        const out = await svc.getRecommendedRulesBySuggestions(ORG, REPO);
        expect(out).toEqual([]);
    });

    // row 4 — wrapper key {result:D}. Same silent drop as row 2.
    it.failing('row 4 — wrapper key {result:D}: recovers the dropped payload', async () => {
        llmRun.mockResolvedValue({
            result: {
                recommendations: [
                    { uuid: REAL_LIBRARY_UUID, reason: 'r', relevanceScore: 8 },
                ],
            },
        });
        const out = await svc.getRecommendedRulesBySuggestions(ORG, REPO);
        expect(out.length).toBeGreaterThan(0);
    });

    it('row 7 — stringified JSON: a string return has no .recommendations → safe []', async () => {
        llmRun.mockResolvedValue(
            JSON.stringify({ recommendations: [{ uuid: REAL_LIBRARY_UUID }] }),
        );
        expect(await svc.getRecommendedRulesBySuggestions(ORG, REPO)).toEqual([]);
    });

    // row 10 — right data, renamed key ({suggestions:[...]}). Silent drop.
    it.failing('row 10 — renamed key {suggestions:[...]}: recovers the dropped payload', async () => {
        llmRun.mockResolvedValue({
            suggestions: [
                { uuid: REAL_LIBRARY_UUID, reason: 'r', relevanceScore: 8 },
            ],
        });
        const out = await svc.getRecommendedRulesBySuggestions(ORG, REPO);
        expect(out.length).toBeGreaterThan(0);
    });

    it('row 11 — case/convention mismatch ({Recommendations}): case-sensitive miss → safe [] (shared drop, ts:1652)', async () => {
        llmRun.mockResolvedValue({
            Recommendations: [{ uuid: REAL_LIBRARY_UUID }],
        });
        expect(await svc.getRecommendedRulesBySuggestions(ORG, REPO)).toEqual([]);
    });

    it('row 12 — partial items (uuid only, other keys missing): tolerated, still maps by uuid', async () => {
        llmRun.mockResolvedValue({
            recommendations: [{ uuid: REAL_LIBRARY_UUID }],
        });
        const out = await svc.getRecommendedRulesBySuggestions(ORG, REPO);
        expect(out.map((r) => r.uuid)).toContain(REAL_LIBRARY_UUID);
    });

    it('row 13 — extra unknown keys alongside the right ones: tolerated, does not crash', async () => {
        llmRun.mockResolvedValue({
            meta: 'ignore me',
            recommendations: [
                {
                    uuid: REAL_LIBRARY_UUID,
                    reason: 'r',
                    relevanceScore: 8,
                    unexpected: true,
                },
            ],
        });
        const out = await svc.getRecommendedRulesBySuggestions(ORG, REPO);
        expect(out.map((r) => r.uuid)).toContain(REAL_LIBRARY_UUID);
    });

    it('row 15 — empty array (both {recommendations:[]} and bare []): safe []', async () => {
        llmRun.mockResolvedValueOnce({ recommendations: [] });
        expect(await svc.getRecommendedRulesBySuggestions(ORG, REPO)).toEqual([]);
        llmRun.mockResolvedValueOnce([]);
        expect(await svc.getRecommendedRulesBySuggestions(ORG, REPO)).toEqual([]);
    });

    it('row 17 — null / undefined return: safe []', async () => {
        llmRun.mockResolvedValueOnce(null);
        expect(await svc.getRecommendedRulesBySuggestions(ORG, REPO)).toEqual([]);
        llmRun.mockResolvedValueOnce(undefined);
        expect(await svc.getRecommendedRulesBySuggestions(ORG, REPO)).toEqual([]);
    });

    // ============================ B. semantic-but-wrong ====================
    it('row 25 — dangling reference: a uuid absent from the library is dropped → safe []', async () => {
        llmRun.mockResolvedValue({
            recommendations: [
                { uuid: 'ghost-uuid-not-in-library', reason: 'r', relevanceScore: 5 },
            ],
        });
        expect(await svc.getRecommendedRulesBySuggestions(ORG, REPO)).toEqual([]);
    });

    // ============================ C. unparseable / transport ===============
    it('row 28 — truncated JSON surfaced as a parse error from LLM.run: fail-safe []', async () => {
        llmRun.mockRejectedValue(new SyntaxError('Unexpected end of JSON input'));
        expect(await svc.getRecommendedRulesBySuggestions(ORG, REPO)).toEqual([]);
    });

    it('row 30 — LLM.run throws (network/timeout): never propagates, fail-safe []', async () => {
        llmRun.mockRejectedValue(new Error('ETIMEDOUT'));
        await expect(
            svc.getRecommendedRulesBySuggestions(ORG, REPO),
        ).resolves.toEqual([]);
    });

    // ============================ D. input variants ========================
    it('row 35 — empty input (no recent PRs): returns [] WITHOUT calling LLM.run', async () => {
        pullRequestsRepository.findRecentByRepositoryId.mockResolvedValue([]);
        expect(await svc.getRecommendedRulesBySuggestions(ORG, REPO)).toEqual([]);
        expect(llmRun).not.toHaveBeenCalled();
    });

    it('row 35b — PRs present but zero suggestions: returns [] WITHOUT calling LLM.run', async () => {
        pullRequestsRepository.findRecentByRepositoryId.mockResolvedValue([
            prWith([]),
        ]);
        expect(await svc.getRecommendedRulesBySuggestions(ORG, REPO)).toEqual([]);
        expect(llmRun).not.toHaveBeenCalled();
    });

    it('row 36 — single suggestion: LLM.run called with suggestionsCount 1', async () => {
        llmRun.mockResolvedValue({ recommendations: [] });
        await svc.getRecommendedRulesBySuggestions(ORG, REPO);
        expect(llmRun.mock.calls[0][0].attrs.suggestionsCount).toBe(1);
    });

    it('row 37 — large input crossing the 50-suggestion cap: payload is capped at 50', async () => {
        pullRequestsRepository.findRecentByRepositoryId.mockResolvedValue([
            prWith(Array.from({ length: 60 }, () => suggestion())),
        ]);
        llmRun.mockResolvedValue({ recommendations: [] });
        await svc.getRecommendedRulesBySuggestions(ORG, REPO);
        expect(llmRun.mock.calls[0][0].attrs.suggestionsCount).toBe(50);
    });

    it('row 38 — duplicate suggestions: not de-duplicated, all forwarded', async () => {
        const dup = suggestion({ suggestionContent: 'same' });
        pullRequestsRepository.findRecentByRepositoryId.mockResolvedValue([
            prWith([dup, { ...dup }, { ...dup }]),
        ]);
        llmRun.mockResolvedValue({ recommendations: [] });
        await svc.getRecommendedRulesBySuggestions(ORG, REPO);
        expect(llmRun.mock.calls[0][0].attrs.suggestionsCount).toBe(3);
    });

    it('row 39 — suggestion with null/undefined fields: mapped without throwing, still forwarded', async () => {
        pullRequestsRepository.findRecentByRepositoryId.mockResolvedValue([
            prWith([
                {
                    label: null,
                    severity: undefined,
                    suggestionContent: null,
                    oneSentenceSummary: null,
                },
            ]),
        ]);
        llmRun.mockResolvedValue({ recommendations: [] });
        const out = await svc.getRecommendedRulesBySuggestions(ORG, REPO);
        expect(out).toEqual([]);
        expect(llmRun).toHaveBeenCalledTimes(1);
        expect(llmRun.mock.calls[0][0].attrs.suggestionsCount).toBe(1);
    });

    it('row 40 — special chars / whitespace in content: JSON-encoded into the prompt, no throw', async () => {
        pullRequestsRepository.findRecentByRepositoryId.mockResolvedValue([
            prWith([
                suggestion({
                    suggestionContent: '<script>💥"quote"\n\ttab</script>',
                }),
            ]),
        ]);
        llmRun.mockResolvedValue({ recommendations: [] });
        await svc.getRecommendedRulesBySuggestions(ORG, REPO);
        expect(llmRun.mock.calls[0][0].user).toContain('💥');
    });

    it('row 41 — off-by-one at the 50 cap: 51→50 and 49→49', async () => {
        llmRun.mockResolvedValue({ recommendations: [] });

        pullRequestsRepository.findRecentByRepositoryId.mockResolvedValue([
            prWith(Array.from({ length: 51 }, () => suggestion())),
        ]);
        await svc.getRecommendedRulesBySuggestions(ORG, REPO);
        expect(llmRun.mock.calls[0][0].attrs.suggestionsCount).toBe(50);

        llmRun.mockClear();
        pullRequestsRepository.findRecentByRepositoryId.mockResolvedValue([
            prWith(Array.from({ length: 49 }, () => suggestion())),
        ]);
        await svc.getRecommendedRulesBySuggestions(ORG, REPO);
        expect(llmRun.mock.calls[0][0].attrs.suggestionsCount).toBe(49);
    });

    it('row 42 — order permutation: assembly forwards items in the given order (no reordering)', async () => {
        llmRun.mockResolvedValue({ recommendations: [] });
        const a = suggestion({ suggestionContent: 'AAA' });
        const b = suggestion({ suggestionContent: 'BBB' });

        pullRequestsRepository.findRecentByRepositoryId.mockResolvedValue([
            prWith([a, b]),
        ]);
        await svc.getRecommendedRulesBySuggestions(ORG, REPO);
        const user1 = llmRun.mock.calls[0][0].user as string;
        expect(user1.indexOf('AAA')).toBeLessThan(user1.indexOf('BBB'));

        llmRun.mockClear();
        pullRequestsRepository.findRecentByRepositoryId.mockResolvedValue([
            prWith([b, a]),
        ]);
        await svc.getRecommendedRulesBySuggestions(ORG, REPO);
        const user2 = llmRun.mock.calls[0][0].user as string;
        expect(user2.indexOf('BBB')).toBeLessThan(user2.indexOf('AAA'));
    });

    // ============================ E. provider / model matrix ===============
    // The service DELEGATES the json_schema-vs-json_object decision to LLM.run:
    // it always hands the raw zod schema, unchanged, whatever slot resolveTaskSlot
    // returns. So the strict-branch models and the fallback-branch models produce
    // an identical request here; the off-schema zoo above already exercises the
    // fallback branch's degraded returns.
    it('E — request assembly is identical across a strict-branch and a fallback-branch slot (policy delegated)', async () => {
        llmRun.mockResolvedValue({ recommendations: [] });

        permission.resolveTaskSlot.mockResolvedValue({
            provider: 'openai',
            model: 'gpt',
        });
        await svc.getRecommendedRulesBySuggestions(ORG, REPO);

        permission.resolveTaskSlot.mockResolvedValue({
            provider: 'moonshotai',
            model: 'kimi-k2',
        });
        await svc.getRecommendedRulesBySuggestions(ORG, REPO);

        const [strict, fallback] = llmRun.mock.calls;
        expect(strict[0].schema).toBe(kodyRulesRecommendationSchema);
        expect(fallback[0].schema).toBe(kodyRulesRecommendationSchema);
        expect(strict[0].system).toBe(fallback[0].system);
        expect(strict[0].runName).toBe(fallback[0].runName);
    });

    // ---- declared-shape invariant across every layer ----------------------
    it('invariant — always returns an array, whatever LLM.run yields', async () => {
        for (const v of [
            { recommendations: [{ uuid: REAL_LIBRARY_UUID }] },
            {},
            null,
            'nonsense',
            42,
            [{ uuid: REAL_LIBRARY_UUID }],
        ]) {
            llmRun.mockResolvedValueOnce(v as any);
            const out = await svc.getRecommendedRulesBySuggestions(ORG, REPO);
            expect(Array.isArray(out)).toBe(true);
        }
        llmRun.mockRejectedValueOnce(new Error('boom'));
        expect(
            Array.isArray(await svc.getRecommendedRulesBySuggestions(ORG, REPO)),
        ).toBe(true);
    });
});

describe('KodyRulesService — LLM.run contract: memory resolution (B2)', () => {
    const ORG = { organizationId: 'org-1', teamId: 'team-1' } as any;

    let repo: { findByOrganizationId: jest.Mock };
    let permission: { resolveTaskSlot: jest.Mock };
    let svc: KodyRulesService;

    // A generated-origin memory with no uuid → drives resolveGeneratedMemoryAction
    // into the LLM branch.
    const genMemory = (over: Record<string, unknown> = {}) => ({
        title: 'incoming title',
        rule: 'incoming rule',
        repositoryId: 'r1',
        directoryId: 'd1',
        path: 'src/a.ts',
        origin: KodyRulesOrigin.PAST_REVIEWS,
        ...over,
    });

    const existingMemory = (uuid: string, over: Record<string, unknown> = {}) => ({
        uuid,
        type: KodyRulesType.MEMORY,
        status: KodyRulesStatus.ACTIVE,
        title: `title ${uuid}`,
        rule: `rule ${uuid}`,
        repositoryId: 'r1',
        directoryId: 'd1',
        path: 'src/a.ts',
        ...over,
    });

    const makeSvc = () => {
        const s = new KodyRulesService(
            repo as any, // 1 kodyRulesRepository
            {} as any, // 2 eventEmitter
            {} as any, // 3 ruleLikeService
            {} as any, // 4 pullRequestsRepository
            {} as any, // 5 kodyRulesValidationService
            {} as any, // 6 mcpManagerService
            {} as any, // 7 observabilityService
            permission as any, // 8 permissionValidationService
            {} as any, // 9 moduleRef
            {} as any, // 10 codeBaseConfigService
            undefined, // 11 kodyRuleSummaryService
        );
        jest.spyOn((s as any).logger, 'log').mockImplementation(() => {});
        jest.spyOn((s as any).logger, 'error').mockImplementation(() => {});
        return s;
    };

    beforeEach(() => {
        jest.clearAllMocks();
        repo = { findByOrganizationId: jest.fn() };
        permission = {
            resolveTaskSlot: jest
                .fn()
                .mockResolvedValue({ provider: 'openai', model: 'gpt' }),
        };
        // One existing ACTIVE memory so the LLM branch is reached.
        repo.findByOrganizationId.mockResolvedValue({
            rules: [existingMemory('m1')],
        });
        svc = makeSvc();
    });

    const resolve = (memory: any) =>
        (svc as any).resolveGeneratedMemoryAction(ORG, memory);

    // ---- Request assembly on the raw boundary -----------------------------
    it('evaluateMemoryActionViaLLM assembles the request: schema D, prompts, runName, org, attrs, byokConfig', async () => {
        llmRun.mockResolvedValue({ action: 'create' });
        await (svc as any).evaluateMemoryActionViaLLM(ORG, genMemory(), [
            existingMemory('m1'),
        ]);

        expect(permission.resolveTaskSlot).toHaveBeenCalledWith(
            ORG,
            LLM_TASK.ruleGeneration,
        );
        const req = llmRun.mock.calls[0][0];
        expect(req.schema).toBe(kodyMemoryResolutionSchema);
        expect(req.system).toBe(prompt_kodyMemoryResolution_system());
        expect(req.user).toContain('incoming title');
        expect(req.runName).toBe('kodyMemoryResolution');
        expect(req.organizationId).toBe('org-1');
        expect(req.byokConfig).toEqual({ provider: 'openai', model: 'gpt' });
        expect(req.attrs).toEqual({ existingMemoriesCount: 1 });
    });

    it('threads byokConfig undefined (managed default) when resolveTaskSlot returns null', async () => {
        permission.resolveTaskSlot.mockResolvedValue(null);
        llmRun.mockResolvedValue({ action: 'create' });
        await (svc as any).evaluateMemoryActionViaLLM(ORG, genMemory(), [
            existingMemory('m1'),
        ]);
        expect(llmRun.mock.calls[0][0].byokConfig).toBeUndefined();
    });

    // ============================ A. output-shape zoo ======================
    it('row 1 — exact D (skip w/ target): resolves to skip against the matched memory', async () => {
        llmRun.mockResolvedValue({ action: 'skip', targetMemoryUuid: 'm1' });
        const res = await resolve(genMemory());
        expect(res).toEqual({
            action: 'skip',
            existingMemory: expect.objectContaining({ uuid: 'm1' }),
        });
    });

    it('row 1b — exact D (update): threads updatedTitle/updatedRule into memoryToPersist', async () => {
        llmRun.mockResolvedValue({
            action: 'update',
            targetMemoryUuid: 'm1',
            updatedTitle: 'Refined',
            updatedRule: 'Refined rule',
        });
        const res = await resolve(genMemory());
        expect(res.action).toBe('update');
        expect(res.memoryToPersist).toEqual(
            expect.objectContaining({
                uuid: 'm1',
                title: 'Refined',
                rule: 'Refined rule',
            }),
        );
        expect(res.targetMemory).toEqual(
            expect.objectContaining({ uuid: 'm1' }),
        );
    });

    it('row 2 — bare array: no .action → documented safe default create (payload preserved)', async () => {
        llmRun.mockResolvedValue([{ action: 'skip', targetMemoryUuid: 'm1' }]);
        const res = await resolve(genMemory());
        expect(res).toEqual({
            action: 'create',
            memoryToPersist: expect.objectContaining({ title: 'incoming title' }),
        });
    });

    it('row 4 — wrapper key {result:D}: no top-level .action → safe default create', async () => {
        llmRun.mockResolvedValue({ result: { action: 'skip', targetMemoryUuid: 'm1' } });
        expect((await resolve(genMemory())).action).toBe('create');
    });

    it('rows 7-9 — stringified / fenced / prose string: no .action → safe default create', async () => {
        for (const v of [
            '{"action":"skip","targetMemoryUuid":"m1"}',
            '```json\n{"action":"skip"}\n```',
            'Sure! {"action":"skip"} hope that helps',
        ]) {
            llmRun.mockResolvedValueOnce(v);
            expect((await resolve(genMemory())).action).toBe('create');
        }
    });

    it('row 10 — renamed key ({decision} instead of {action}): safe default create', async () => {
        llmRun.mockResolvedValue({ decision: 'skip', targetMemoryUuid: 'm1' });
        expect((await resolve(genMemory())).action).toBe('create');
    });

    it('row 11 — case mismatch ({Action:"skip"}): safe default create', async () => {
        llmRun.mockResolvedValue({ Action: 'skip', targetMemoryUuid: 'm1' });
        expect((await resolve(genMemory())).action).toBe('create');
    });

    it('row 12 — partial object (action:update but no targetMemoryUuid & no exact match): defaults to create', async () => {
        repo.findByOrganizationId.mockResolvedValue({
            rules: [existingMemory('m1', { title: 'unrelated', rule: 'unrelated' })],
        });
        llmRun.mockResolvedValue({ action: 'update' });
        expect((await resolve(genMemory())).action).toBe('create');
    });

    it('row 13 — extra unknown keys alongside a valid action: tolerated', async () => {
        llmRun.mockResolvedValue({
            action: 'skip',
            targetMemoryUuid: 'm1',
            extra: 'ignore',
            confidence: 0.9,
        });
        expect((await resolve(genMemory())).action).toBe('skip');
    });

    it('row 17 — null / undefined: safe default create', async () => {
        llmRun.mockResolvedValueOnce(null);
        expect((await resolve(genMemory())).action).toBe('create');
        llmRun.mockResolvedValueOnce(undefined);
        expect((await resolve(genMemory())).action).toBe('create');
    });

    // ============================ B. semantic-but-wrong ====================
    it('row 24 — enum out of allowed set (action:"URGENT"): falls through to safe default create', async () => {
        llmRun.mockResolvedValue({ action: 'URGENT', targetMemoryUuid: 'm1' });
        expect((await resolve(genMemory())).action).toBe('create');
    });

    it('row 25 — dangling targetMemoryUuid (skip, uuid not in existing, no exact match): defaults to create', async () => {
        repo.findByOrganizationId.mockResolvedValue({
            rules: [existingMemory('m1', { title: 'unrelated', rule: 'unrelated' })],
        });
        llmRun.mockResolvedValue({ action: 'skip', targetMemoryUuid: 'ghost' });
        expect((await resolve(genMemory())).action).toBe('create');
    });

    it('row 25b — dangling targetMemoryUuid BUT exact text match rescues the reference', async () => {
        // targetMemoryUuid is wrong, yet the incoming text exactly matches m1 →
        // the isExactMemoryMatch fallback still resolves skip against m1.
        repo.findByOrganizationId.mockResolvedValue({
            rules: [
                existingMemory('m1', {
                    title: 'incoming title',
                    rule: 'incoming rule',
                }),
            ],
        });
        llmRun.mockResolvedValue({ action: 'skip', targetMemoryUuid: 'ghost' });
        const res = await resolve(genMemory());
        expect(res).toEqual({
            action: 'skip',
            existingMemory: expect.objectContaining({ uuid: 'm1' }),
        });
    });

    it('row 27 — unicode/newlines/emoji in string fields: preserved (trimmed) through the update path', async () => {
        llmRun.mockResolvedValue({
            action: 'update',
            targetMemoryUuid: 'm1',
            updatedTitle: '  🚀 Título\n  ',
            updatedRule: '  regra café\t',
        });
        const res = await resolve(genMemory());
        expect(res.memoryToPersist.title).toBe('🚀 Título');
        expect(res.memoryToPersist.rule).toBe('regra café');
    });

    // ============================ C. unparseable / transport ===============
    it('row 28 — truncated JSON error from LLM.run: caught → safe default create, logged', async () => {
        llmRun.mockRejectedValue(new SyntaxError('Unexpected end of JSON input'));
        const res = await resolve(genMemory());
        expect(res.action).toBe('create');
        expect((svc as any).logger.error).toHaveBeenCalled();
    });

    it('row 30 — LLM.run throws (network): never propagates → safe default create', async () => {
        llmRun.mockRejectedValue(new Error('ECONNRESET'));
        await expect(resolve(genMemory())).resolves.toEqual(
            expect.objectContaining({ action: 'create' }),
        );
    });

    // ============================ D. input variants ========================
    it('row 35 — no existing memories: resolves create WITHOUT calling LLM.run', async () => {
        repo.findByOrganizationId.mockResolvedValue({ rules: [] });
        const res = await resolve(genMemory());
        expect(res.action).toBe('create');
        expect(llmRun).not.toHaveBeenCalled();
    });

    it('row 35b — non-generated origin short-circuits to null (no LLM, no resolution)', async () => {
        const res = await resolve(genMemory({ origin: KodyRulesOrigin.MANUAL }));
        expect(res).toBeNull();
        expect(llmRun).not.toHaveBeenCalled();
    });

    it('row 35c — memory already carrying a uuid short-circuits to null', async () => {
        const res = await resolve(genMemory({ uuid: 'already-has-one' }));
        expect(res).toBeNull();
        expect(llmRun).not.toHaveBeenCalled();
    });

    it('row 36 — single existing memory: LLM.run called with existingMemoriesCount 1', async () => {
        llmRun.mockResolvedValue({ action: 'create' });
        await resolve(genMemory());
        expect(llmRun.mock.calls[0][0].attrs.existingMemoriesCount).toBe(1);
    });

    it('row 37 — large existing set crossing the prompt cap: attrs count is the full length, prompt slices to 50', async () => {
        const many = Array.from({ length: 60 }, (_, i) =>
            existingMemory(`m${i}`),
        );
        repo.findByOrganizationId.mockResolvedValue({ rules: many });
        llmRun.mockResolvedValue({ action: 'create' });
        await resolve(genMemory());
        const req = llmRun.mock.calls[0][0];
        expect(req.attrs.existingMemoriesCount).toBe(60);
        // prompt builder caps the embedded list at 50
        expect(req.user).toContain('m0');
        expect(req.user).not.toContain('"m59"');
    });

    it('row 38 — duplicate existing memories: forwarded as-is (count reflects duplicates)', async () => {
        const d = existingMemory('dup');
        repo.findByOrganizationId.mockResolvedValue({
            rules: [d, { ...d }, { ...d }],
        });
        llmRun.mockResolvedValue({ action: 'create' });
        await resolve(genMemory());
        expect(llmRun.mock.calls[0][0].attrs.existingMemoriesCount).toBe(3);
    });

    it('row 39 — existing memory with null/undefined fields: mapped without throwing', async () => {
        repo.findByOrganizationId.mockResolvedValue({
            rules: [
                {
                    uuid: 'm1',
                    type: KodyRulesType.MEMORY,
                    status: KodyRulesStatus.ACTIVE,
                    title: null,
                    rule: undefined,
                    repositoryId: null,
                    directoryId: undefined,
                    path: null,
                },
            ],
        });
        llmRun.mockResolvedValue({ action: 'create' });
        await expect(resolve(genMemory())).resolves.toEqual(
            expect.objectContaining({ action: 'create' }),
        );
        expect(llmRun).toHaveBeenCalledTimes(1);
    });

    it('row 40 — special chars / emoji in incoming memory: JSON-encoded into the prompt, no throw', async () => {
        llmRun.mockResolvedValue({ action: 'create' });
        await resolve(genMemory({ title: '💥"quote"\n<tag>' }));
        expect(llmRun.mock.calls[0][0].user).toContain('💥');
    });

    it('row 41 — off-by-one at the 50-item prompt cap: 51 in → count 51, item 51 not embedded', async () => {
        const many = Array.from({ length: 51 }, (_, i) =>
            existingMemory(`k${i}`),
        );
        repo.findByOrganizationId.mockResolvedValue({ rules: many });
        llmRun.mockResolvedValue({ action: 'create' });
        await resolve(genMemory());
        const req = llmRun.mock.calls[0][0];
        expect(req.attrs.existingMemoriesCount).toBe(51);
        expect(req.user).not.toContain('"k50"');
    });

    it('row 42 — order permutation: existing memories forwarded in given order', async () => {
        llmRun.mockResolvedValue({ action: 'create' });
        repo.findByOrganizationId.mockResolvedValue({
            rules: [existingMemory('AAA'), existingMemory('BBB')],
        });
        await resolve(genMemory());
        const u1 = llmRun.mock.calls[0][0].user as string;
        expect(u1.indexOf('AAA')).toBeLessThan(u1.indexOf('BBB'));

        llmRun.mockClear();
        repo.findByOrganizationId.mockResolvedValue({
            rules: [existingMemory('BBB'), existingMemory('AAA')],
        });
        await resolve(genMemory());
        const u2 = llmRun.mock.calls[0][0].user as string;
        expect(u2.indexOf('BBB')).toBeLessThan(u2.indexOf('AAA'));
    });

    // ============================ E. provider / model matrix ===============
    it('E — schema + prompts identical across a strict-branch and a fallback-branch slot (policy delegated)', async () => {
        llmRun.mockResolvedValue({ action: 'create' });

        permission.resolveTaskSlot.mockResolvedValue({ provider: 'anthropic' });
        await resolve(genMemory());

        permission.resolveTaskSlot.mockResolvedValue({ provider: 'z-ai' });
        await resolve(genMemory());

        const [strict, fallback] = llmRun.mock.calls;
        expect(strict[0].schema).toBe(kodyMemoryResolutionSchema);
        expect(fallback[0].schema).toBe(kodyMemoryResolutionSchema);
        expect(strict[0].system).toBe(fallback[0].system);
    });

    // ---- declared-shape invariant -----------------------------------------
    it('invariant — always resolves to a resolution object with .action (or null on short-circuit)', async () => {
        for (const v of [
            { action: 'skip', targetMemoryUuid: 'm1' },
            {},
            null,
            'nonsense',
            [],
            42,
        ]) {
            llmRun.mockResolvedValueOnce(v as any);
            const res = await resolve(genMemory());
            expect(res).not.toBeNull();
            expect(typeof res.action).toBe('string');
        }
        llmRun.mockRejectedValueOnce(new Error('boom'));
        expect((await resolve(genMemory())).action).toBe('create');
    });
});

describe("KodyRulesService.findMemories — a connection's own global memories", () => {
    const memory = (
        uuid: string,
        centralizedConfig?: Record<string, unknown>,
    ) => ({
        uuid,
        title: uuid,
        rule: 'remember this',
        repositoryId: 'global',
        type: 'memory',
        status: KodyRulesStatus.ACTIVE,
        ...(centralizedConfig ? { centralizedConfig } : {}),
    });
    const rules = [
        memory('workspace-wide'),
        memory('gitlab-only', {
            path: 'x.yml',
            status: 'synced',
            sourceConnectionId: 'gl-b',
            connectionScoped: true,
        }),
    ];

    const service = () =>
        new KodyRulesService(
            {
                findByOrganizationId: jest.fn().mockResolvedValue({ rules }),
            } as any,
            {} as any,
            {} as any,
            {} as any,
            {
                getMemoryRulesForContext: jest.fn((_path, all) => all),
            } as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            undefined,
        );

    it("finds another connection's own global memory only for that connection", async () => {
        const onGithub = await service().findMemories({
            organizationId: 'org-1',
            teamId: 'team-1',
            integrationId: 'gh-a',
        });
        const onGitlab = await service().findMemories({
            organizationId: 'org-1',
            teamId: 'team-1',
            integrationId: 'gl-b',
        });

        expect(onGithub.map((m) => m.title)).toEqual(['workspace-wide']);
        expect(onGitlab.map((m) => m.title).sort()).toEqual([
            'gitlab-only',
            'workspace-wide',
        ]);
    });
});

describe('KodyRulesService: the conversation source of a chat-written item', () => {
    const ORG = { organizationId: 'org-1', teamId: 'team-1' } as any;
    const SYSTEM = {
        userId: 'kody-memory-mcp-tool',
        userEmail: 'kody@kodus.io',
    };
    const conversationSource = {
        platformType: 'GITHUB',
        repository: { id: '42', name: 'acme/ledger' },
        pullRequest: {
            number: 7,
            url: 'https://github.com/acme/ledger/pull/7',
        },
        comment: {
            id: '99',
            url: 'https://github.com/acme/ledger/pull/7#discussion_r99',
        },
        requestedBy: { login: 'dev', id: '1' },
    };

    let repo: {
        findByOrganizationId: jest.Mock;
        create: jest.Mock;
        addRule: jest.Mock;
        updateRule: jest.Mock;
    };
    let codeBaseConfig: { getSimpleConfig: jest.Mock };
    let svc: KodyRulesService;

    beforeEach(() => {
        jest.clearAllMocks();
        repo = {
            findByOrganizationId: jest.fn().mockResolvedValue({
                uuid: 'doc-1',
                rules: [],
            }),
            create: jest.fn(async (doc: any) => doc),
            addRule: jest.fn(async (_doc: string, rule: any) => ({
                rules: [rule],
            })),
            updateRule: jest.fn(),
        };
        codeBaseConfig = {
            getSimpleConfig: jest.fn().mockResolvedValue({
                kodyKnowledgeApproval: { enabled: true },
            }),
        };
        svc = new KodyRulesService(
            repo as any,
            { emit: jest.fn() } as any,
            {} as any,
            {} as any,
            {
                validateRulesLimit: jest.fn().mockResolvedValue(true),
            } as any,
            {} as any,
            {} as any,
            { resolveTaskSlot: jest.fn().mockResolvedValue(null) } as any,
            {
                get: jest.fn(() => {
                    throw new Error('not wired');
                }),
            } as any,
            codeBaseConfig as any,
            undefined,
        );
        jest.spyOn((svc as any).logger, 'log').mockImplementation(() => {});
        jest.spyOn((svc as any).logger, 'error').mockImplementation(() => {});
    });

    const chatRule = (over: Record<string, unknown> = {}) =>
        ({
            title: 'Use the ledger client',
            rule: 'Call the ledger through its client',
            type: KodyRulesType.STANDARD,
            severity: 'medium',
            repositoryId: '42',
            origin: KodyRulesOrigin.MCP_AGENT,
            status: KodyRulesStatus.PENDING,
            conversationSource,
            ...over,
        }) as any;

    it("keeps it on the organization's first rule", async () => {
        repo.findByOrganizationId.mockResolvedValue(null);

        await svc.createOrUpdate(ORG, chatRule(), SYSTEM);

        expect(
            repo.create.mock.calls[0][0].rules[0].conversationSource,
        ).toEqual(conversationSource);
    });

    it('keeps it on a rule added to the organization', async () => {
        await svc.createOrUpdate(ORG, chatRule(), SYSTEM);

        expect(repo.addRule.mock.calls[0][1].conversationSource).toEqual(
            conversationSource,
        );
    });

    it('keeps it on a memory waiting for approval', async () => {
        const result = await svc.createOrUpdateMemory(
            ORG,
            {
                title: 'Ledger calls go through its client',
                rule: 'Call the ledger through its client',
                type: KodyRulesType.MEMORY,
                origin: KodyRulesOrigin.MCP_AGENT,
                status: KodyRulesStatus.ACTIVE,
                repositoryId: '42',
                directoryId: null,
                path: null,
                conversationSource,
            } as any,
            SYSTEM,
        );

        expect(result?.requiresApproval).toBe(true);
        const pending = repo.addRule.mock.calls[0][1];
        expect(pending.status).toBe(KodyRulesStatus.PENDING);
        expect(pending.conversationSource).toEqual(conversationSource);
    });

    it('keeps it on a request to change an existing memory', async () => {
        const existing = {
            uuid: 'm1',
            type: KodyRulesType.MEMORY,
            status: KodyRulesStatus.ACTIVE,
            title: 'Ledger calls',
            rule: 'Use the ledger',
            repositoryId: '42',
            origin: KodyRulesOrigin.MANUAL,
        };
        repo.findByOrganizationId.mockResolvedValue({
            uuid: 'doc-1',
            rules: [existing],
        });
        llmRun.mockResolvedValue({
            action: 'update',
            targetMemoryUuid: 'm1',
            updatedRule: 'Call the ledger through its client',
        });

        await svc.createOrUpdateMemory(
            ORG,
            {
                title: 'Ledger calls',
                rule: 'Call the ledger through its client',
                type: KodyRulesType.MEMORY,
                origin: KodyRulesOrigin.MCP_AGENT,
                status: KodyRulesStatus.ACTIVE,
                repositoryId: '42',
                directoryId: null,
                path: null,
                conversationSource,
            } as any,
            SYSTEM,
        );

        const request = repo.addRule.mock.calls[0][1];
        expect(request.targetRuleUuid).toBe('m1');
        expect(request.conversationSource).toEqual(conversationSource);
    });

    describe('once stored', () => {
        const pending = {
            uuid: 'p1',
            type: KodyRulesType.MEMORY,
            status: KodyRulesStatus.PENDING,
            title: 'Ledger calls go through its client',
            rule: 'Call the ledger through its client',
            repositoryId: '42',
            origin: KodyRulesOrigin.MCP_AGENT,
            conversationSource,
        };
        let stored: { uuid: string; rules: Record<string, unknown>[] };

        // The repository as Mongo applies an update: the changed fields
        // written onto the stored rule.
        beforeEach(() => {
            stored = { uuid: 'doc-1', rules: [{ ...pending }] };
            repo.findByOrganizationId.mockImplementation(async () =>
                structuredClone(stored),
            );
            repo.updateRule.mockImplementation(
                async (_doc: string, ruleId: string, fields: object) => {
                    const rule = stored.rules.find((r) => r.uuid === ruleId);
                    Object.assign(rule, fields);
                    return structuredClone(stored);
                },
            );
        });

        const storedMemory = () => stored.rules.find((r) => r.uuid === 'p1');

        it('keeps it when the memory is approved', async () => {
            await svc.createOrUpdate(
                ORG,
                { ...pending, status: KodyRulesStatus.ACTIVE } as any,
                SYSTEM,
            );

            expect(storedMemory()).toMatchObject({
                status: KodyRulesStatus.ACTIVE,
                conversationSource,
            });
        });

        it('keeps it when the memory is edited without it', async () => {
            await svc.createOrUpdate(
                ORG,
                {
                    uuid: 'p1',
                    title: 'Ledger calls',
                    rule: 'Always call the ledger through its client',
                } as any,
                SYSTEM,
            );

            expect(storedMemory()).toMatchObject({
                title: 'Ledger calls',
                rule: 'Always call the ledger through its client',
                conversationSource,
            });
        });
    });
});
