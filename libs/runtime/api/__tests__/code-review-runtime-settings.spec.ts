import { ParametersKey } from '@libs/core/domain/enums/parameters-key.enum';

import { CodeReviewRuntimeSettingsReader } from '../infrastructure/code-review-runtime-settings.reader';

it('reads the active review configuration once per team and honors an explicit repository false', async () => {
    const findByKey = jest.fn((_key, { teamId }) =>
        Promise.resolve({
            configValue:
                teamId === 'team-1'
                    ? {
                          configs: { runtimeEnabled: true },
                          repositories: [
                              {
                                  id: 'paused',
                                  configs: { runtimeEnabled: false },
                              },
                              { id: 'inherited', configs: {} },
                          ],
                      }
                    : { configs: {}, repositories: [] },
        }),
    );
    const reader = new CodeReviewRuntimeSettingsReader({ findByKey } as any);
    const enabled = await reader.load('org-1', ['team-1', 'team-1', 'team-2']);
    expect(findByKey).toHaveBeenCalledTimes(2);
    expect(findByKey).toHaveBeenCalledWith(ParametersKey.CODE_REVIEW_CONFIG, {
        organizationId: 'org-1',
        teamId: 'team-1',
    });
    expect(enabled('team-1', 'paused')).toBe(false);
    expect(enabled('team-1', 'inherited')).toBe(true);
    expect(enabled('team-2', 'inherited')).toBeUndefined();
});

it('resolves runtimePolicy and riskAssessmentActive with repository override over global', async () => {
    const findByKey = jest.fn(() =>
        Promise.resolve({
            configValue: {
                configs: {
                    runtimeEnabled: true,
                    riskAssessmentActive: true,
                    runtimePolicy: { mode: 'risk', riskUnavailable: 'manual' },
                },
                repositories: [
                    {
                        id: 'repo-override',
                        configs: {
                            runtimePolicy: { mode: 'automatic' },
                        },
                    },
                    { id: 'repo-inherit', configs: {} },
                ],
            },
        }),
    );
    const reader = new CodeReviewRuntimeSettingsReader({ findByKey } as any);
    const prefs = await reader.load('org-1', ['team-1']);
    expect(prefs('team-1', 'repo-inherit')).toEqual({
        enabled: true,
        mode: 'risk',
        riskUnavailable: 'manual',
        riskAssessmentActive: true,
    });
    expect(prefs('team-1', 'repo-override')).toEqual({
        enabled: true,
        mode: 'automatic',
        riskUnavailable: 'manual',
        riskAssessmentActive: true,
    });
});
