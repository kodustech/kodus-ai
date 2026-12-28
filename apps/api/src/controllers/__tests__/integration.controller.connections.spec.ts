import { IntegrationController } from '../integration.controller';

/** A member granted some Git connections learns nothing about the others. */
describe('IntegrationController for a member granted some connections', () => {
    const make = (granted: string[] | null) => {
        const check = { execute: jest.fn().mockResolvedValue(false) };
        const codeManagement = {
            isIssuesSupported: jest.fn(
                async (at: { integrationId?: string }) =>
                    !at.integrationId || at.integrationId === 'github-1',
            ),
        };
        const controller = new IntegrationController(
            {} as any,
            {} as any,
            check as any,
            {} as any,
            {} as any,
            {} as any,
            codeManagement as any,
            { user: { organization: { uuid: 'org-1' } } } as any,
            {
                restrictionFor: jest
                    .fn()
                    .mockResolvedValue(
                        granted && { connectionIds: new Set(granted) },
                    ),
            } as any,
        );
        return { controller, check, codeManagement };
    };

    it('checks a platform only among the granted connections', async () => {
        const { controller, check } = make(['azure-1']);
        await controller.checkHasConnectionByPlatform({ platform: 'GITHUB' });
        expect(check.execute).toHaveBeenCalledWith(
            { platform: 'GITHUB' },
            new Set(['azure-1']),
        );
    });

    it.each([
        ['only connections without issues', ['azure-1'], false],
        ['one with issues', ['azure-1', 'github-1'], true],
        ['none', [], false],
        ['every connection', null, true],
    ])(
        'answers issue support for a member granted %s',
        async (_, granted, expected) => {
            const { controller } = make(granted);
            await expect(controller.isIssuesSupported('team-1')).resolves.toBe(
                expected,
            );
        },
    );
});
