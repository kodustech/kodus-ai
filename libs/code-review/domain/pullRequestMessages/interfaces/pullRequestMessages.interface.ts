import {
    ConfigLevel,
    PullRequestMessageStatus,
} from '@libs/core/infrastructure/config/types/general/pullRequestMessages.type';

export interface IPullRequestMessageContent {
    content: string;
    status: PullRequestMessageStatus;
}

export interface IPullRequestMessages {
    uuid?: string;
    organizationId: string;
    configLevel: ConfigLevel;
    repositoryId?: string;
    startReviewMessage?: IPullRequestMessageContent;
    endReviewMessage?: IPullRequestMessageContent;
    errorReviewMessage?: IPullRequestMessageContent;
    directoryId?: string;
    globalSettings?: {
        hideComments?: boolean;
        suggestionCopyPrompt?: boolean;
    };
}

/** Every message and setting a config level resolves to once defaults apply. */
export interface ICustomMessageConfig {
    startReviewMessage: IPullRequestMessageContent;
    endReviewMessage: IPullRequestMessageContent;
    errorReviewMessage: IPullRequestMessageContent;
    globalSettings: {
        hideComments: boolean;
        suggestionCopyPrompt: boolean;
    };
}
