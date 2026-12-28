import {
    selectedRepositoriesByFullName,
    selectedRepositoriesOf,
    selectedRepositoryById,
    storedFullNameOf,
} from './selected-repositories';

const reader = (rows: unknown[]) => ({
    findAllOfTeamByConfigKey: jest.fn(async () => rows as any),
});
const workspace = { organizationId: 'org', teamId: 'team' };

describe('the repositories a workspace selected', () => {
    const rows = [
        {
            integration: { uuid: 'conn-github' },
            configValue: [
                { id: 1, name: 'web', full_name: 'Acme/web' },
                { id: 2, name: 'api', full_name: 'Acme/api' },
            ],
        },
        {
            integration: { uuid: 'conn-gitlab' },
            configValue: [{ id: 2, name: 'group/sub/api' }],
        },
        {
            integration: { uuid: 'conn-azure' },
            configValue: [{ id: 'g-1', name: 'mine', organizationName: 'p' }],
        },
        { integration: { uuid: 'conn-empty' }, configValue: null },
        { configValue: [{ id: 9, name: 'no-connection' }] },
    ];

    it('come from every connection, each with the connection it is selected on', async () => {
        const selected = await selectedRepositoriesOf(reader(rows), workspace);

        expect(
            selected.map((entry) => [entry.integrationId, entry.repository.id]),
        ).toEqual([
            ['conn-github', 1],
            ['conn-github', 2],
            ['conn-gitlab', 2],
            ['conn-azure', 'g-1'],
        ]);
    });

    it('are those of the named connection when one is named', async () => {
        const selected = await selectedRepositoriesOf(reader(rows), {
            ...workspace,
            integrationId: 'conn-gitlab',
        });

        expect(selected.map((entry) => entry.repository.name)).toEqual([
            'group/sub/api',
        ]);
    });

    it('are none without a workspace', async () => {
        const read = reader(rows);

        expect(
            await selectedRepositoriesOf(read, {
                organizationId: 'org',
                teamId: '',
            }),
        ).toEqual([]);
        expect(read.findAllOfTeamByConfigKey).not.toHaveBeenCalled();
    });

    it('are found by id only when one connection selects that id', async () => {
        const selected = await selectedRepositoriesOf(reader(rows), workspace);

        expect(selectedRepositoryById(selected, '1')?.integrationId).toBe(
            'conn-github',
        );
        expect(selectedRepositoryById(selected, 2)).toBeUndefined();
        expect(selectedRepositoryById(selected, '404')).toBeUndefined();
        expect(selectedRepositoryById(selected, undefined)).toBeUndefined();
    });

    it('are found by owner/name in the forms each platform stores', async () => {
        const selected = await selectedRepositoriesOf(reader(rows), workspace);
        const connections = (fullName: string) =>
            selectedRepositoriesByFullName(selected, fullName).map(
                (entry) => entry.integrationId,
            );

        expect(connections('acme/WEB')).toEqual(['conn-github']);
        expect(connections('group/sub/api')).toEqual(['conn-gitlab']);
        expect(connections('p/mine')).toEqual(['conn-azure']);
        expect(connections('other/web')).toEqual([]);
        expect(connections('web')).toEqual([]);
    });

    it('name a stored repository by its own owner/name', () => {
        expect(storedFullNameOf({ name: 'web', full_name: 'Acme/web' })).toBe(
            'Acme/web',
        );
        expect(storedFullNameOf({ name: 'group/sub/api' })).toBe(
            'group/sub/api',
        );
        expect(storedFullNameOf({ name: 'web' })).toBeUndefined();
    });
});
