import { ActionType } from '@libs/core/infrastructure/config/types/general/codeReviewSettingsLog.type';

import { CodeReviewSettingsLogService } from './codeReviewSettingsLog.service';

/**
 * Every plan writes its audit entries: the Cockpit timeline reads them
 * (#2964). Reading the log stays an enterprise feature, gated on the
 * controller (EnterpriseTierGuard), not here.
 */
describe('CodeReviewSettingsLogService — writes on every plan', () => {
    it('logs a code review config change for an organization on a limited plan', async () => {
        const configHandler = { logCodeReviewConfig: jest.fn() };
        const kodyRulesHandler = { logKodyRuleAction: jest.fn() };
        const service = new CodeReviewSettingsLogService(
            {} as any,
            kodyRulesHandler as any,
            configHandler as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
        );
        const params = {
            organizationAndTeamData: {
                organizationId: 'free-org',
                teamId: 't',
            },
            userInfo: { userId: 'u', userEmail: 'u@x.io' },
            actionType: ActionType.EDIT,
            oldConfig: {},
            newConfig: {},
        };

        await service.registerCodeReviewConfigLog(params as any);
        await service.registerKodyRulesLog(params as any);

        expect(configHandler.logCodeReviewConfig).toHaveBeenCalledWith(params);
        expect(kodyRulesHandler.logKodyRuleAction).toHaveBeenCalledWith(params);
    });
});
