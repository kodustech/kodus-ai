import {
    CentralizedConfigPrService,
    CentralizedMutationPullRequestRequest,
} from '@libs/centralized-config/infrastructure/adapters/services/centralized-config-pr.service';
import { dumpCentralizedYaml } from '@libs/centralized-config/utils/yaml-dump';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import {
    IKodyRule,
    IKodyRuleConversationSource,
    KodyRulesStatus,
    KodyRulesType,
} from '@libs/kodyRules/domain/interfaces/kodyRules.interface';

export type KodyRuleMutationOperation = 'create' | 'update' | 'delete';

interface BuildKodyRuleCentralizedMutationRequestParams {
    centralizedConfigPrService: CentralizedConfigPrService;
    organizationAndTeamData: OrganizationAndTeamData;
    repositoryId?: string;
    groupFolderName?: string;
    ruleContent: Partial<IKodyRule>;
    ruleType: KodyRulesType;
    operation: KodyRuleMutationOperation;
    /** Where the stored rule was synced from, when a caller's payload replaced it. */
    ruleSource?: IKodyRule['centralizedConfig'];
}

export function buildKodyRuleCentralizedMutationRequest(
    params: BuildKodyRuleCentralizedMutationRequestParams,
): CentralizedMutationPullRequestRequest {
    const isMemory = params.ruleType === KodyRulesType.MEMORY;
    const rulesDirectory = isMemory ? 'memories' : 'review';
    const operationLabel =
        params.operation === 'delete' ? 'remove' : params.operation;

    return {
        organizationAndTeamData: params.organizationAndTeamData,
        repositoryId: params.repositoryId,
        ruleSource: params.ruleSource ?? params.ruleContent.centralizedConfig,
        files: ({ repositoryFolder }) => {
            const path = buildKodyRuleCentralizedFilePath({
                centralizedConfigPrService: params.centralizedConfigPrService,
                repositoryFolder,
                rulesDirectory,
                ruleContent: params.ruleContent,
                groupFolderName: params.groupFolderName,
            });

            if (params.operation === 'delete') {
                return [{ path, operation: 'delete' }];
            }

            return [
                {
                    path,
                    content: formatRuleToYaml(params.ruleContent),
                    operation: 'upsert',
                },
            ];
        },
        title: ({ repositoryFolder }) =>
            `${params.operation === 'delete' ? 'Remove' : 'Update'} ${isMemory ? 'Kody Memory' : 'Kody Rule'} from ${repositoryFolder}`,
        description:
            params.operation === 'delete'
                ? 'This pull request proposes removing a centralized Kody file.'
                : [
                      'This pull request proposes a centralized Kody configuration change.',
                      conversationSourceLine(
                          params.ruleContent.conversationSource,
                      ),
                  ]
                      .filter(Boolean)
                      .join('\n\n'),
        commitMessage: `${operationLabel} ${isMemory ? 'memory' : 'rule'} via centralized config`,
        sourceBranch: () =>
            `kodus-centralized-${params.ruleType}-${params.operation}-${Date.now()}`,
    };
}

/**
 * Who asked Kody for this change, and where. The login is in code so the
 * config PR mentions nobody; the repository and PR too, so the code host does
 * not link `#7` to the config repository's own PR 7.
 */
function conversationSourceLine(
    source: IKodyRuleConversationSource | undefined,
): string | undefined {
    if (!source) return undefined;
    const where = `Asked by ${inlineCode(source.requestedBy.login)} on ${inlineCode(
        `${source.repository.name}#${source.pullRequest.number}`,
    )}`;
    if (source.comment.url)
        return `${where} in [this comment](${linkTarget(source.comment.url)}).`;
    if (source.pullRequest.url) {
        return `${where} in [this pull request](${linkTarget(source.pullRequest.url)}).`;
    }
    return `${where}.`;
}

// A line break would end the code span and let the rest of the name render
// as Markdown (a mention, a link).
const inlineCode = (value: string) =>
    `\`${value
        .replace(/`/g, '')
        .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
        .replace(/ {2,}/g, ' ')
        .trim()}\``;

// Brackets or spaces would end the link early.
const linkTarget = (url: string) =>
    url.replace(
        /[()<>\s]/g,
        (c) =>
            `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
    );

export function buildKodyRuleCentralizedFilePath(params: {
    centralizedConfigPrService: CentralizedConfigPrService;
    repositoryFolder: string;
    rulesDirectory: string;
    ruleContent: Partial<IKodyRule>;
    groupFolderName?: string;
}): string {
    const normalizedPath = normalizeCentralizedPath(
        params.ruleContent.centralizedConfig?.path,
    );

    if (normalizedPath) {
        return normalizedPath;
    }

    const fileName = params.centralizedConfigPrService.buildRuleFileName(
        params.ruleContent.title,
        params.ruleContent.uuid,
    );

    if (params.groupFolderName) {
        return params.centralizedConfigPrService.buildDirectoryGroupRulesPath(
            params.repositoryFolder,
            params.groupFolderName,
            params.rulesDirectory,
            fileName,
        );
    }

    return params.centralizedConfigPrService.buildCentralizedPath({
        repositoryFolder: params.repositoryFolder,
        relativePath: `.kody-rules/${params.rulesDirectory}/${fileName}`,
    });
}

function normalizeCentralizedPath(path?: string): string | null {
    const normalized = path?.trim();

    if (
        !normalized ||
        normalized.startsWith('/') ||
        normalized.includes('..')
    ) {
        return null;
    }

    return normalized;
}

export function formatRuleToYaml(rule: Partial<IKodyRule>): string {
    const ruleForYaml = {
        title: rule.title,
        rule: rule.rule,
        // Generated rules carry the model's casing (`High`); rule files use the
        // documented lowercase values.
        ...(rule.severity ? { severity: rule.severity.toLowerCase() } : {}),
        ...(rule.scope ? { scope: rule.scope } : {}),
        ...(rule.path ? { path: rule.path } : {}),
        ...(rule.examples ? { examples: rule.examples } : {}),
        ...(rule.inheritance ? { inheritance: rule.inheritance } : {}),
        // Present = enforced. A paused rule stays in the config but is not
        // enforced; absence means enabled (keeps active-rule files unchanged).
        ...(rule.status === KodyRulesStatus.PAUSED ? { enabled: false } : {}),
    };

    // `examples`/`inheritance` arrive as DTO class instances, which js-yaml
    // refuses to dump. Same hazard on every centralized-config dump, so it is
    // handled in one place.
    return dumpCentralizedYaml(ruleForYaml);
}
