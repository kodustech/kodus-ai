import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ApiResponseBaseDto } from './api-response.dto';

export class KodyRulesLimitDto {
    @ApiProperty()
    total: number;
}

export class KodyRulesLimitResponseDto extends ApiResponseBaseDto {
    @ApiProperty({ type: KodyRulesLimitDto })
    data: KodyRulesLimitDto;
}

export class KodyRulesSyncStatusDto {
    @ApiProperty()
    kodyRulesGeneratorEnabledFirstTime: boolean;

    @ApiProperty({
        description:
            'Rules the onboarding import made from coding-agent files that were removed when those files stopped becoming rules.',
    })
    removedOnboardingImports: number;
}

export class KodyRulesSyncStatusResponseDto extends ApiResponseBaseDto {
    @ApiProperty({ type: KodyRulesSyncStatusDto })
    data: KodyRulesSyncStatusDto;
}

export class KodyRulesBucketDto {
    @ApiProperty()
    slug: string;

    @ApiProperty()
    title: string;

    @ApiProperty()
    description: string;

    @ApiProperty()
    rulesCount: number;
}

export class KodyRulesBucketsResponseDto extends ApiResponseBaseDto {
    @ApiProperty({ type: KodyRulesBucketDto, isArray: true })
    data: KodyRulesBucketDto[];
}

export class KodyRulesExampleDto {
    @ApiProperty()
    snippet: string;

    @ApiProperty()
    isCorrect: boolean;
}

export class KodyRulesLibraryRuleDto {
    @ApiProperty()
    title: string;

    @ApiProperty()
    rule: string;

    @ApiProperty()
    why_is_this_important: string;

    @ApiProperty()
    severity: string;

    @ApiProperty()
    bad_example: string;

    @ApiProperty()
    good_example: string;

    @ApiProperty({ type: KodyRulesExampleDto, isArray: true })
    examples: KodyRulesExampleDto[];

    @ApiProperty()
    language: string;

    @ApiProperty({ format: 'uuid' })
    uuid: string;

    @ApiProperty({ type: String, isArray: true })
    buckets: string[];

    @ApiProperty()
    scope: string;

    @ApiProperty()
    plug_and_play: boolean;

    @ApiProperty()
    positiveCount: number;

    @ApiProperty()
    negativeCount: number;

    @ApiProperty({
        nullable: true,
        type: Object,
        description: 'Optional user feedback metadata (provider-specific).',
        additionalProperties: true,
    })
    userFeedback: Record<string, unknown> | null;
}

export class KodyRulesPaginationDto {
    @ApiProperty()
    currentPage: number;

    @ApiProperty()
    totalPages: number;

    @ApiProperty()
    totalItems: number;

    @ApiProperty()
    itemsPerPage: number;

    @ApiProperty()
    hasNextPage: boolean;

    @ApiProperty()
    hasPreviousPage: boolean;
}

export class KodyRulesLibraryDataDto {
    @ApiProperty({ type: KodyRulesLibraryRuleDto, isArray: true })
    data: KodyRulesLibraryRuleDto[];

    @ApiProperty({ type: KodyRulesPaginationDto })
    pagination: KodyRulesPaginationDto;
}

export class KodyRulesLibraryResponseDto extends ApiResponseBaseDto {
    @ApiProperty({ type: KodyRulesLibraryDataDto })
    data: KodyRulesLibraryDataDto;
}

export class KodyRuleInheritanceDto {
    @ApiProperty()
    inheritable: boolean;

    @ApiProperty({ type: String, isArray: true })
    exclude: string[];

    @ApiProperty({ type: String, isArray: true })
    include: string[];
}

export class KodyRuleExternalReferenceDto {
    @ApiProperty()
    filePath: string;

    @ApiProperty({ nullable: true })
    description?: string;

    @ApiProperty({ nullable: true })
    repositoryName?: string;
}

export class KodyRuleSyncErrorDto {
    @ApiProperty()
    type: string;

    @ApiProperty({ nullable: true })
    message?: string;

    @ApiProperty({
        type: Object,
        description: 'Provider-specific error details.',
        additionalProperties: true,
    })
    details: Record<string, unknown>;
}

export class KodyRuleConversationSourceRepositoryDto {
    @ApiProperty()
    id: string;

    @ApiProperty({ description: 'Full name when known, e.g. `acme/ledger`.' })
    name: string;
}

export class KodyRuleConversationSourcePullRequestDto {
    @ApiProperty()
    number: number;

    @ApiPropertyOptional()
    url?: string;
}

export class KodyRuleConversationSourceCommentDto {
    @ApiProperty()
    id: string;

    @ApiPropertyOptional()
    url?: string;
}

export class KodyRuleConversationSourceRequesterDto {
    @ApiProperty({ description: "The requester's login on the code host." })
    login: string;

    @ApiPropertyOptional()
    name?: string;

    @ApiPropertyOptional()
    id?: string;
}

export class KodyRuleConversationSourceDto {
    @ApiProperty({
        enum: ['GITHUB', 'GITLAB', 'BITBUCKET', 'AZURE_REPOS', 'FORGEJO'],
    })
    platformType: string;

    @ApiProperty({ type: KodyRuleConversationSourceRepositoryDto })
    repository: KodyRuleConversationSourceRepositoryDto;

    @ApiProperty({ type: KodyRuleConversationSourcePullRequestDto })
    pullRequest: KodyRuleConversationSourcePullRequestDto;

    @ApiProperty({ type: KodyRuleConversationSourceCommentDto })
    comment: KodyRuleConversationSourceCommentDto;

    @ApiProperty({ type: KodyRuleConversationSourceRequesterDto })
    requestedBy: KodyRuleConversationSourceRequesterDto;
}

export class KodyRuleDto {
    @ApiProperty({ format: 'uuid' })
    uuid: string;

    @ApiProperty()
    title: string;

    @ApiProperty()
    rule: string;

    @ApiProperty({ nullable: true })
    path?: string | null;

    @ApiProperty({ nullable: true })
    sourcePath?: string | null;

    @ApiProperty({ nullable: true })
    sourceAnchor?: string | null;

    @ApiProperty()
    severity: string;

    @ApiProperty()
    status: string;

    @ApiProperty({ nullable: true })
    repositoryId?: string | null;

    @ApiProperty({ nullable: true })
    directoryId?: string | null;

    @ApiProperty({ type: KodyRulesExampleDto, isArray: true, nullable: true })
    examples?: KodyRulesExampleDto[] | null;

    @ApiPropertyOptional({
        description:
            'Explicit provenance (manual, library, past_reviews, repo_file_sync, onboarding_repo_analysis, mcp_agent, cli).',
    })
    origin?: string;

    @ApiPropertyOptional({
        type: KodyRuleConversationSourceDto,
        description:
            'Set when Kody wrote the rule or memory from a pull request conversation: the PR, the comment that asked and who wrote it.',
    })
    conversationSource?: KodyRuleConversationSourceDto;

    @ApiProperty()
    scope: string;

    @ApiProperty({ type: KodyRuleInheritanceDto })
    inheritance: KodyRuleInheritanceDto;

    @ApiProperty()
    createdAt: string;

    @ApiProperty()
    updatedAt: string;

    @ApiPropertyOptional()
    referenceProcessingStatus?: string | null;

    @ApiProperty({ type: KodyRuleExternalReferenceDto, isArray: true })
    externalReferences: KodyRuleExternalReferenceDto[];

    @ApiProperty({ type: KodyRuleSyncErrorDto, isArray: true })
    syncErrors: KodyRuleSyncErrorDto[];

    @ApiPropertyOptional({
        description:
            'Deprecated. Used to mark rules whose source file carried `@kody-sync`; no longer set.',
    })
    pinnedSync?: boolean;

    @ApiPropertyOptional({
        nullable: true,
        enum: ['not_a_rule_template'],
        description:
            "Set when the rule's .kody/rules file stopped parsing as a rule template; the rule keeps its last text.",
    })
    sourceFileIssue?: 'not_a_rule_template' | null;

    @ApiPropertyOptional({
        description:
            'True when this rule is PAUSED because activating it would exceed the free plan\'s active-rule quota, rather than a user-initiated pause. The web UI renders these as "Locked" with an upgrade CTA instead of a plain resume toggle.',
    })
    lockedByPlan?: boolean;
}

export class KodyRuleResponseDto extends ApiResponseBaseDto {
    @ApiProperty({ type: KodyRuleDto })
    data: KodyRuleDto;
}

export class KodyRulesArrayResponseDto extends ApiResponseBaseDto {
    @ApiProperty({ type: KodyRuleDto, isArray: true })
    data: KodyRuleDto[];
}

export class KodyRulesPendingCountsDto {
    @ApiProperty()
    total: number;

    @ApiProperty()
    rules: number;

    @ApiProperty()
    memories: number;
}

export class KodyRulesPendingDataDto {
    @ApiProperty({ type: KodyRuleDto, isArray: true })
    items: KodyRuleDto[];

    @ApiProperty({ type: KodyRulesPendingCountsDto })
    counts: KodyRulesPendingCountsDto;
}

export class KodyRulesPendingResponseDto extends ApiResponseBaseDto {
    @ApiProperty({ type: KodyRulesPendingDataDto })
    data: KodyRulesPendingDataDto;
}

export class KodyRulesFindByOrgDataDto {
    @ApiProperty()
    _uuid: string;

    @ApiProperty()
    _organizationId: string;

    @ApiProperty({ type: KodyRuleDto, isArray: true })
    _rules: KodyRuleDto[];

    @ApiProperty()
    _createdAt: string;

    @ApiProperty()
    _updatedAt: string;
}

export class KodyRulesFindByOrgResponseDto extends ApiResponseBaseDto {
    @ApiProperty({ type: KodyRulesFindByOrgDataDto })
    data: KodyRulesFindByOrgDataDto;
}

export class KodyRulesFastSyncDataDto {
    @ApiProperty({ type: KodyRuleDto, isArray: true })
    rules: KodyRuleDto[];

    @ApiProperty({ type: String, isArray: true })
    skippedFiles: string[];

    @ApiProperty({
        type: Object,
        isArray: true,
        description: 'Sync errors (provider-specific shape).',
    })
    errors: Record<string, unknown>[];
}

export class KodyRulesFastSyncResponseDto extends ApiResponseBaseDto {
    @ApiProperty({ type: KodyRulesFastSyncDataDto })
    data: KodyRulesFastSyncDataDto;
}

export class KodyRulesInheritedDataDto {
    @ApiProperty({ type: KodyRuleDto, isArray: true })
    globalRules: KodyRuleDto[];

    @ApiProperty({ type: KodyRuleDto, isArray: true })
    repoRules: KodyRuleDto[];

    @ApiProperty({ type: KodyRuleDto, isArray: true })
    directoryRules: KodyRuleDto[];
}

export class KodyRulesInheritedResponseDto extends ApiResponseBaseDto {
    @ApiProperty({ type: KodyRulesInheritedDataDto })
    data: KodyRulesInheritedDataDto;
}
