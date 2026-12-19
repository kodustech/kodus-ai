import {
    CodeReviewConfig,
    CodeReviewConfigWithoutLLMProvider,
    FileChange,
    KodusConfigFile,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { CodeReviewParameter } from '@libs/core/infrastructure/config/types/general/codeReviewConfig.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';

/** The provider failed to answer whether kodus-config.yml exists, as opposed to it being absent. */
export class KodusConfigFileReadError extends Error {
    constructor(cause: unknown) {
        super('Could not read kodus-config.yml from the provider', { cause });
        this.name = 'KodusConfigFileReadError';
    }
}

export const CODE_BASE_CONFIG_SERVICE_TOKEN = Symbol.for(
    'CodeBaseConfigService',
);

export interface ICodeBaseConfigService {
    getConfig(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { name: string; id: string },
        preliminaryFiles: Pick<FileChange, 'filename'>[],
    ): Promise<CodeReviewConfig>;

    getMergedCodeReviewConfigs(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { name: string; id: string },
        parameter: CodeReviewParameter,
        defaultBranch: string,
        preliminaryFiles?: Pick<FileChange, 'filename'>[],
        /** A provider failure on kodus-config.yml throws KodusConfigFileReadError instead of reading as "no file". */
        options?: { throwOnReadError?: boolean },
    ): Promise<CodeReviewConfigWithoutLLMProvider>;

    /** Whether a skip may be told on the PR, as the review would resolve it. Read-only. */
    getSkipFeedbackSettings(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { name: string; id: string },
        preliminaryFiles: Pick<FileChange, 'filename'>[],
    ): Promise<
        Pick<CodeReviewConfig, 'showStatusFeedback' | 'automatedReviewActive'>
    >;

    getApprovalLabelConfig(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { name: string; id: string },
        files: Pick<FileChange, 'filename'>[],
    ): Promise<CodeReviewConfigWithoutLLMProvider>;

    getSimpleConfig(
        organizationAndTeamData: OrganizationAndTeamData,
        params: {
            repositoryId?: string;
            directoryId?: string;
            preliminaryFiles?: FileChange[];
        },
    ): Promise<CodeReviewConfigWithoutLLMProvider>;

    getCodeManagementAuthenticationPlatform(
        organizationAndTeamData: OrganizationAndTeamData,
    );
    getCodeManagementPatConfigAndRepositories(
        organizationAndTeamData: OrganizationAndTeamData,
    );
    getCodeManagementConfigAndRepositories(
        organizationAndTeamData: OrganizationAndTeamData,
    );

    getDirectoryIdForPath(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { name: string; id: string },
        affectedPath: string,
    ): Promise<string | undefined>;

    getDefaultBranch(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { name: string; id: string },
    ): Promise<string>;

    getKodusConfigFile(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
        overrideConfig?: boolean;
        tolerateReviewSettingsErrors?: boolean;
        directoryPath?: string;
        directoryId?: string;
        defaultBranch?: string;
        removeProperties?: boolean;
        /** A non-boolean `conversation.implicitReplies` was dropped. */
        onRejectedImplicitReplies?: () => void;
        /** A provider failure on the read throws KodusConfigFileReadError instead of reading as "no file". */
        throwOnReadError?: boolean;
    }): Promise<KodusConfigFile | undefined>;

    getE2BIpAddress(): Promise<string | null>;
}
