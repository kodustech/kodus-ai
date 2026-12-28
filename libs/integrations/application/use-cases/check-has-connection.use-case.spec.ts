import { CheckHasIntegrationByPlatformUseCase } from './check-has-connection.use-case';

describe('CheckHasIntegrationByPlatformUseCase', () => {
    const make = (rows: { uuid: string; integrationCategory: string }[]) =>
        new CheckHasIntegrationByPlatformUseCase(
            {
                find: jest.fn().mockResolvedValue(rows),
                findOne: jest.fn().mockResolvedValue(rows[0]),
            } as any,
            { user: { organization: { uuid: 'org-1' } } } as any,
        );
    const params = { platform: 'GITHUB', category: 'CODE_MANAGEMENT' };
    const git = { uuid: 'c-1', integrationCategory: 'CODE_MANAGEMENT' };
    const tasks = { uuid: 'c-2', integrationCategory: 'PROJECT_MANAGEMENT' };

    it('answers for the whole workspace when the caller reads every connection', async () => {
        await expect(make([git]).execute(params)).resolves.toBe(true);
    });

    it.each([
        ['a Git connection not granted', git, ['c-9'], false],
        ['a granted Git connection', git, ['c-1'], true],
        ['a connection that is not a Git one', tasks, [], true],
    ])('for a restricted member, %s', async (_, row, granted, expected) => {
        await expect(
            make([row]).execute(params, new Set(granted)),
        ).resolves.toBe(expected);
    });
});
