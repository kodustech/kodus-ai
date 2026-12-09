/**
 * Background writers that spend money, call an LLM or contact people skip
 * an organization that is being deleted. Each is given a guard that marks
 * `org-gone` as deleting.
 */
import { OrganizationParametersKey } from '@libs/core/domain/enums/organization-parameters-key.enum';
import { KodusCreditsMeteringService } from '@libs/analytics/application/credits/kodus-credits-metering.service';
import { SpendLimitConfigService } from '@libs/analytics/application/spend-limit/spend-limit-config.service';
import { BusinessLogicRecheckService } from '@libs/platform/application/services/business-logic-recheck.service';
import { SecurityScanSchedulesUseCase } from '@libs/security-scan/application/security-scan-schedules.use-case';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
    }),
}));

const guard = {
    isDeleting: jest.fn(async (id: string) => id === 'org-gone'),
    liveOnly: jest.fn(async (ids: string[]) =>
        ids.filter((id) => id !== 'org-gone'),
    ),
};
const withGuard = <T>(service: T): T => {
    (service as any).deletionGuard = guard;
    return service;
};

describe('guarded background writers', () => {
    it('does not meter Kodus credits for an organization being deleted', async () => {
        const kodusCredential = {
            version: 2,
            credentials: [{ provider: 'kodus' }],
        };
        const params = {
            find: jest.fn().mockResolvedValue([
                {
                    organization: { uuid: 'org-live' },
                    configValue: kodusCredential,
                },
                {
                    organization: { uuid: 'org-gone' },
                    configValue: kodusCredential,
                },
            ]),
        };
        const service = withGuard(
            new KodusCreditsMeteringService(
                {} as any,
                params as any,
                {} as any,
            ),
        );
        const ids = await service.listOrganizationsWithKodusCredential();
        expect(params.find).toHaveBeenCalledWith({
            configKey: OrganizationParametersKey.BYOK_CONFIG,
        });
        expect(ids).toEqual(['org-live']);
    });

    it('does not evaluate spend limits of an organization being deleted', async () => {
        const config = { enabled: true, monthlyLimitUsd: 10 };
        const params = {
            find: jest.fn().mockResolvedValue([
                { organization: { uuid: 'org-live' }, configValue: config },
                { organization: { uuid: 'org-gone' }, configValue: config },
            ]),
        };
        const service = withGuard(
            new SpendLimitConfigService(params as any, {} as any, {} as any),
        );
        const enabled = await service.listEnabledOrganizations();
        expect(enabled.map((e) => e.organizationId)).toEqual(['org-live']);
    });

    it('does not re-check business logic for an organization being deleted', async () => {
        const runs = {
            claimPendingRecheck: jest
                .fn()
                .mockResolvedValueOnce({
                    id: 'run-1',
                    organizationId: 'org-gone',
                })
                .mockResolvedValueOnce(null),
            update: jest.fn(),
        };
        const validation = { validate: jest.fn() };
        const service = withGuard(
            new BusinessLogicRecheckService(
                runs as any,
                validation as any,
                {} as any,
                {} as any,
            ),
        );
        const recheck = jest.spyOn(service as any, 'recheck');

        await expect(service.recheckPending()).resolves.toBe(0);
        expect(recheck).not.toHaveBeenCalled();
    });

    it('does not start a scheduled deep scan for an organization being deleted', async () => {
        const schedules = {
            findDue: jest.fn().mockResolvedValue([
                {
                    uuid: 'sch-1',
                    organizationId: 'org-gone',
                    teamId: 't',
                    cadence: 'weekly',
                    nextRunAt: new Date(),
                    repository: { id: 'r' },
                },
            ]),
            claim: jest.fn().mockResolvedValue(true),
            recordRun: jest.fn(),
        };
        const start = { execute: jest.fn() };
        const useCase = withGuard(
            new SecurityScanSchedulesUseCase(
                schedules as any,
                start as any,
                { isEnabledFor: jest.fn().mockResolvedValue(true) } as any,
                {} as any,
            ),
        );

        await expect(useCase.runDue()).resolves.toBe(0);
        expect(schedules.claim).not.toHaveBeenCalled();
        expect(start.execute).not.toHaveBeenCalled();
    });
});
