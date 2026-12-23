import { IntegrationConfigKey } from '@libs/core/domain/enums/Integration-config-key.enum';

import { IIntegrationConfigService } from '../../integrationConfigs/contracts/integration-config.service.contracts';
import { repositoryNamesOf } from './repository-names';

/** A repository the workspace selected, as stored, with the Git connection it is selected on. */
export type SelectedRepository = {
    integrationId: string;
    repository: Record<string, unknown> & { id: string | number; name: string };
};

type SelectionReader = Pick<
    IIntegrationConfigService,
    'findAllOfTeamByConfigKey'
>;

/**
 * Every repository the workspace selected, across its active Git
 * connections (or of the one named). What a provider call is made on comes
 * from these records, not from what a request says about a repository.
 */
export async function selectedRepositoriesOf(
    integrationConfigService: SelectionReader,
    workspace: {
        organizationId?: string;
        teamId?: string;
        integrationId?: string;
    },
): Promise<SelectedRepository[]> {
    if (!workspace?.organizationId || !workspace?.teamId) return [];

    const rows =
        (await integrationConfigService.findAllOfTeamByConfigKey(
            IntegrationConfigKey.REPOSITORIES,
            {
                organizationId: workspace.organizationId,
                teamId: workspace.teamId,
            },
        )) ?? [];

    return rows.flatMap((row) => {
        const integrationId = row?.integration?.uuid;
        if (
            !integrationId ||
            (workspace.integrationId &&
                workspace.integrationId !== integrationId) ||
            !Array.isArray(row.configValue)
        ) {
            return [];
        }
        return (row.configValue as SelectedRepository['repository'][])
            .filter(
                (repository) =>
                    repository?.id !== undefined &&
                    repository?.id !== null &&
                    typeof repository?.name === 'string' &&
                    !!repository.name,
            )
            .map((repository) => ({ integrationId, repository }));
    });
}

/**
 * The selected repository with this id. Ids repeat across servers: one
 * listed by several connections cannot be told apart and answers none.
 */
export function selectedRepositoryById(
    selected: SelectedRepository[],
    id: string | number | null | undefined,
): SelectedRepository | undefined {
    if (id === undefined || id === null || id === '') return undefined;
    const matches = selected.filter(
        (entry) => String(entry.repository.id) === String(id),
    );
    return matches.length === 1 ? matches[0] : undefined;
}

/** The selected repositories that go by this `owner/name` (any case). */
export function selectedRepositoriesByFullName(
    selected: SelectedRepository[],
    fullName: string | null | undefined,
): SelectedRepository[] {
    const wanted = fullName?.trim().toLowerCase();
    if (!wanted || !wanted.includes('/')) return [];
    return selected.filter((entry) =>
        repositoryNamesOf(entry.repository).full.includes(wanted),
    );
}

/** The `owner/name` a stored repository goes by, as stored. */
export function storedFullNameOf(
    repository: Record<string, unknown>,
): string | undefined {
    const candidates = [
        repository?.full_name,
        repository?.organizationName && repository?.name
            ? `${repository.organizationName}/${repository.name}`
            : undefined,
        repository?.name,
    ];
    return candidates.find(
        (name): name is string =>
            typeof name === 'string' && name.includes('/'),
    );
}
