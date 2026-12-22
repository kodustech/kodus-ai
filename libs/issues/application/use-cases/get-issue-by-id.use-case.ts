import { Inject, Injectable } from '@nestjs/common';
import { IssueSource } from '@libs/issues/domain/interfaces/issues.interface';
import { IssueStatus } from '@libs/core/infrastructure/config/types/general/issues.type';
import { REQUEST } from '@nestjs/core';

import {
    CODE_REVIEW_FEEDBACK_SERVICE_TOKEN,
    ICodeReviewFeedbackService,
} from '@libs/code-review/domain/codeReviewFeedback/contracts/codeReviewFeedback.service.contract';
import { KODY_ISSUES_MANAGEMENT_SERVICE_TOKEN } from '@libs/code-review/domain/contracts/KodyIssuesManagement.contract';
import { IntegrationConfigKey } from '@libs/core/domain/enums/Integration-config-key.enum';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';
import {
    IIntegrationConfigService,
    INTEGRATION_CONFIG_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import {
    IIssuesService,
    ISSUES_SERVICE_TOKEN,
} from '@libs/issues/domain/contracts/issues.service.contract';

import { IssuesEntity } from '@libs/issues/domain/entities/issues.entity';
import { readerCheckForReader } from '@libs/issues/domain/reader-check';
import { repositoryHost } from '@libs/issues/domain/scan-fingerprint';
import { IIssueDetails } from '@libs/issues/domain/interfaces/kodyIssuesManagement.interface';
import { KodyIssuesManagementService } from '@libs/issues/infrastructure/adapters/service/kodyIssuesManagement.service';

@Injectable()
export class GetIssueByIdUseCase implements IUseCase {
    constructor(
        @Inject(ISSUES_SERVICE_TOKEN)
        private readonly issuesService: IIssuesService,

        @Inject(CODE_REVIEW_FEEDBACK_SERVICE_TOKEN)
        private readonly codeReviewFeedbackService: ICodeReviewFeedbackService,

        @Inject(KODY_ISSUES_MANAGEMENT_SERVICE_TOKEN)
        private readonly kodyIssuesManagementService: KodyIssuesManagementService,

        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfigService: IIntegrationConfigService,

        @Inject(REQUEST)
        private readonly request: Request & {
            user: {
                uuid: string;
                organization: { uuid: string };
            };
        },

        private readonly authorizationService: AuthorizationService,
    ) {}

    async execute(id: string): Promise<IIssueDetails | null> {
        const issue = await this.issuesService.findById(id);

        // The repository-scoped check below builds its subject from the
        // caller's organization, never the issue's, so an issue of another
        // organization must be filtered out here.
        if (
            !issue ||
            !issue.repository?.id ||
            issue.organizationId !== this.request.user?.organization?.uuid
        ) {
            return null;
        }

        await this.authorizationService.ensure({
            user: this.request.user,
            action: Action.Read,
            resource: ResourceType.Issues,
            repoIds: [issue.repository.id],
        });

        const codeReviewFeedback =
            await this.codeReviewFeedbackService.getByOrganizationId(
                issue.organizationId,
            );

        const reactions = await this.calculateTotalReactions(
            issue,
            codeReviewFeedback,
        );

        let httpUrl = issue.repository.url ?? null;

        // Azure and Forgejo links are built from the repository's own URL,
        // which only its integration config holds.
        if (
            issue.repository.platform === PlatformType.AZURE_REPOS ||
            issue.repository.platform === PlatformType.FORGEJO
        ) {
            httpUrl = (await this.configuredHttpUrl(issue)) ?? httpUrl;
        }

        const dataToBuildUrls = {
            platform: issue.repository.platform,
            repositoryName: issue.repository.name,
            repositoryFullName: issue.repository.full_name,
            httpUrl: httpUrl,
            repositoryUrl: issue.repository.url ?? null,
            instance: await this.instanceOrigin(issue, httpUrl),
        };

        const prUrls = await this.selectAllPrNumbers(issue, dataToBuildUrls);

        const enrichedContributingSuggestions =
            await this.kodyIssuesManagementService.enrichContributingSuggestions(
                issue.contributingSuggestions,
                issue.organizationId,
            );

        return {
            id: issue.uuid,
            title: issue.title,
            description: issue.description,
            age: await this.kodyIssuesManagementService.ageCalculation(issue),
            label: issue.label,
            severity: issue.severity,
            status: issue.status,
            contributingSuggestions: enrichedContributingSuggestions.map(
                (suggestion) => ({
                    id: suggestion.id,
                    prNumber: suggestion.prNumber,
                    prAuthor: suggestion.prAuthor,
                    language: suggestion.language,
                    existingCode: suggestion.existingCode,
                    improvedCode: suggestion.improvedCode,
                }),
            ),
            fileLink: {
                label: issue.filePath,
                // A scan finding is at the commit its last scan read, which
                // may be on any branch; a review issue keeps the main link.
                url: this.buildFileUrl(
                    dataToBuildUrls,
                    issue.filePath,
                    issue.source === IssueSource.SECURITY_SCAN
                        ? issue.lastSeenCommitSha
                        : undefined,
                ),
            },
            prLinks: prUrls.map((pr) => ({
                label: pr.number,
                url: pr.url,
            })),
            repositoryLink: {
                label: issue.repository.name,
                url: this.buildRepositoryUrl(dataToBuildUrls),
            },
            language: issue.language,
            reactions,
            gitOrganizationName: issue.repository.full_name.split('/')[0],
            repository: {
                id: issue.repository.id,
                name: issue.repository.name,
            },
            ...(issue.source === IssueSource.SECURITY_SCAN && {
                source: issue.source,
                security: {
                    cwe: issue.cwe,
                    vulnerabilityClass: issue.vulnerabilityClass,
                    symbol: issue.symbol,
                    startLine: issue.startLine,
                    endLine: issue.endLine,
                    evidence: issue.evidence?.readerCheck
                        ? {
                              ...issue.evidence,
                              readerCheck: readerCheckForReader(
                                  issue.evidence.readerCheck,
                                  {
                                      lastSeenCommitSha:
                                          issue.lastSeenCommitSha,
                                  },
                              ),
                          }
                        : issue.evidence,
                    lastSeenAt: issue.lastSeenAt,
                    candidateFixes:
                        issue.status === IssueStatus.OPEN
                            ? issue.candidateFixes
                            : undefined,
                    verifiedFixes: issue.verifiedFixes,
                    fixChecks: issue.fixChecks,
                    occurrences: issue.occurrences,
                    dismissal:
                        issue.status === IssueStatus.DISMISSED
                            ? issue.dismissal
                            : undefined,
                    agreement: issue.agreements?.length
                        ? {
                              mine: issue.agreements.some(
                                  (a) => a.userId === this.request.user.uuid,
                              ),
                              by: issue.agreements.map(
                                  (a) => a.email ?? a.userId,
                              ),
                          }
                        : undefined,
                    // A reopened duplicate is its own issue again.
                    duplicateOf:
                        issue.status === IssueStatus.DISMISSED
                            ? issue.duplicateOf
                            : undefined,
                },
                owner: issue.owner,
            }),
        };
    }

    //#region Auxiliary functions
    /**
     * Where a scan finding's Git instance serves its pages (GitHub
     * Enterprise, a self-hosted GitLab or Forgejo) when the issue holds no
     * URL of its own: the origin of the URL its organization lists the
     * repository with, scheme and port as served. `https` on the recorded
     * host only when that URL cannot be read.
     */
    private async instanceOrigin(
        issue: IssuesEntity,
        listedForPlatform: string | null,
    ): Promise<string | undefined> {
        const { host, url, platform } = issue.repository;
        if (!host || url) return undefined;
        // Azure and Forgejo had theirs read already.
        const listed =
            platform === PlatformType.AZURE_REPOS ||
            platform === PlatformType.FORGEJO
                ? listedForPlatform
                : await this.configuredHttpUrl(issue);
        try {
            if (listed) return new URL(listed).origin;
        } catch {
            // Unreadable: the recorded host.
        }
        return `https://${host}`;
    }

    /**
     * The repository's URL as the issue's own organization lists it, on the
     * issue's platform: another organization (or platform) can hold a
     * repository with the same id, and so can another instance of the
     * platform, which a scan finding records (`repository.host`).
     */
    private async configuredHttpUrl(
        issue: IssuesEntity,
    ): Promise<string | null> {
        const { id, platform, host } = issue.repository;
        // A failed read leaves the issue without that link, not unreadable.
        const configs = await this.integrationConfigService
            .findByOrganizationAndConfigKey(
                issue.organizationId,
                IntegrationConfigKey.REPOSITORIES,
            )
            .catch(() => null);
        for (const config of configs ?? []) {
            if (config.integration?.platform !== platform) continue;
            const listed = (
                Array.isArray(config.configValue) ? config.configValue : []
            ).find(
                (r) =>
                    String(r?.id) === String(id) &&
                    (!host || repositoryHost(r?.http_url) === host),
            );
            if (listed?.http_url) return listed.http_url;
        }
        return null;
    }

    private async calculateTotalReactions(
        issue: IssuesEntity,
        codeReviewFeedback: any[],
    ): Promise<{ thumbsUp: number; thumbsDown: number }> {
        if (!codeReviewFeedback?.length) {
            return { thumbsUp: 0, thumbsDown: 0 };
        }

        const suggestionIds = new Set<string>();

        if (issue.contributingSuggestions?.length) {
            issue.contributingSuggestions.forEach((suggestion) => {
                if (suggestion.id) {
                    suggestionIds.add(suggestion.id);
                }
            });
        }

        const allRelevantFeedbacks = codeReviewFeedback?.filter(
            (feedback) =>
                feedback?.suggestionId &&
                suggestionIds.has(feedback.suggestionId),
        );

        let totalThumbsUp = 0;
        let totalThumbsDown = 0;

        allRelevantFeedbacks.forEach((feedback) => {
            if (feedback.reactions) {
                if (typeof feedback.reactions.thumbsUp === 'number') {
                    totalThumbsUp += feedback.reactions.thumbsUp;
                }
                if (typeof feedback.reactions.thumbsDown === 'number') {
                    totalThumbsDown += feedback.reactions.thumbsDown;
                }
            }
        });

        return {
            thumbsUp: totalThumbsUp,
            thumbsDown: totalThumbsDown,
        };
    }

    private async selectAllPrNumbers(
        issue: IssuesEntity,
        dataToBuildUrls: {
            platform: PlatformType;
            repositoryName: string;
            repositoryFullName: string;
            httpUrl: string;
            repositoryUrl?: string;
            instance?: string;
        },
    ): Promise<
        {
            number: string;
            url: string;
        }[]
    > {
        const prNumbers = new Set<string>();

        if (issue.contributingSuggestions?.length) {
            issue.contributingSuggestions.forEach((suggestion) => {
                if (suggestion.prNumber) {
                    prNumbers.add(suggestion.prNumber.toString());
                }
            });
        }

        const repositoryUrl = this.buildRepositoryUrl(dataToBuildUrls);

        issue.repository.url = repositoryUrl;

        const orderedPrNumbers = Array.from(prNumbers).sort(
            (a, b) => parseInt(a) - parseInt(b),
        );

        return orderedPrNumbers.map((prNumber) => ({
            number: prNumber,
            url: this.buildPullRequestUrl(dataToBuildUrls, prNumber),
        }));
    }

    //#endregion

    //#region Build URLs
    private buildFileUrl(
        data: {
            platform: PlatformType;
            repositoryName: string;
            repositoryFullName: string;
            httpUrl: string;
            repositoryUrl?: string;
            instance?: string;
        },
        filePath: string,
        commitSha?: string,
    ): string {
        const cleanFilePath = filePath.startsWith('/')
            ? filePath.substring(1)
            : filePath;
        const branch = commitSha || 'main';

        const repositoryUrl = this.buildRepositoryUrl(data);
        if (!repositoryUrl) {
            return '';
        }

        switch (data.platform) {
            case PlatformType.GITHUB:
                return `${repositoryUrl}/blob/${branch}/${cleanFilePath}`;
            case PlatformType.GITLAB:
                return `${repositoryUrl}/-/blob/${branch}/${cleanFilePath}`;
            case PlatformType.AZURE_REPOS:
                return `${repositoryUrl}?path=/${cleanFilePath}${commitSha ? `&version=GC${commitSha}` : ''}`;
            case PlatformType.BITBUCKET:
                return `https://bitbucket.org/${data.repositoryFullName}/src/${branch}/${cleanFilePath}`;
            case PlatformType.FORGEJO:
                return commitSha
                    ? `${repositoryUrl}/src/commit/${commitSha}/${cleanFilePath}`
                    : `${repositoryUrl}/src/branch/${branch}/${cleanFilePath}`;
            default:
                throw new Error(`Platform not supported: ${data.platform}`);
        }
    }

    private buildPullRequestUrl(
        data: {
            platform: PlatformType;
            repositoryName: string;
            repositoryFullName: string;
            httpUrl: string;
            repositoryUrl?: string;
            instance?: string;
        },
        prNumber: string,
    ): string {
        const repositoryUrl = this.buildRepositoryUrl(data);
        if (!repositoryUrl) {
            return '';
        }

        switch (data.platform) {
            case PlatformType.GITHUB:
                return `${repositoryUrl}/pull/${prNumber}`;
            case PlatformType.GITLAB:
                return `${repositoryUrl}/-/merge_requests/${prNumber}`;
            case PlatformType.AZURE_REPOS:
                return `${repositoryUrl}/pullrequest/${prNumber}`;
            case PlatformType.BITBUCKET:
                return `https://bitbucket.org/${data.repositoryFullName}/pull-requests/${prNumber}`;
            case PlatformType.FORGEJO:
                return `${repositoryUrl}/pulls/${prNumber}`;
            default:
                throw new Error(`Platform not supported: ${data.platform}`);
        }
    }

    /** Empty when the repository's URL is unknown: no link, never "null/…". */
    private buildRepositoryUrl(data: {
        platform: PlatformType;
        repositoryFullName: string;
        httpUrl: string;
        repositoryUrl?: string;
        instance?: string;
    }): string {
        switch (data.platform) {
            case PlatformType.GITHUB:
                if (data.repositoryUrl) {
                    try {
                        const parsedRepositoryUrl = new URL(data.repositoryUrl);
                        return `${parsedRepositoryUrl.origin}/${data.repositoryFullName}`;
                    } catch {
                        // Fall back to cloud URL when stored repository URL is malformed.
                    }
                }

                return `${data.instance ?? 'https://github.com'}/${data.repositoryFullName}`;
            case PlatformType.GITLAB: {
                const gitlabUrl = data.instance
                    ? data.instance
                    : process.env.WEB_GITLAB_OAUTH_URL
                      ? new URL(process.env.WEB_GITLAB_OAUTH_URL).origin
                      : 'https://gitlab.com';
                return `${gitlabUrl}/${data.repositoryFullName}`;
            }
            case PlatformType.AZURE_REPOS:
                return data.httpUrl ?? '';
            case PlatformType.BITBUCKET:
                return `https://bitbucket.org/${data.repositoryFullName}`;
            case PlatformType.FORGEJO: {
                // The clone URL, without its `.git`.
                const url =
                    data.repositoryUrl ||
                    data.httpUrl ||
                    (data.instance
                        ? `${data.instance}/${data.repositoryFullName}`
                        : '');
                return url.replace(/\.git$/, '').replace(/\/$/, '');
            }
            default:
                throw new Error(`Platform not supported: ${data.platform}`);
        }
    }
    //#endregion
}
