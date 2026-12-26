import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { IssueStatus } from '@libs/core/infrastructure/config/types/general/issues.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { LabelType } from '@libs/common/utils/codeManagement/labels';
import { SeverityLevel } from '@libs/common/utils/enums/severityLevel.enum';

import type {
    IIssue,
    IIssueEvidence,
    IIssueOccurrence,
    IIssueOwner,
} from './issues.interface';

export interface IIssueDetails {
    id: string;
    title: string;
    description: string;
    age: string;
    label: LabelType;
    severity: SeverityLevel;
    status: IssueStatus;
    contributingSuggestions: IContributingSuggestion[];
    fileLink: {
        label: string;
        url: string;
    };
    prLinks: {
        label: string;
        url: string;
    }[];
    repositoryLink: {
        label: string;
        url: string;
    };
    language: string;
    reactions: {
        thumbsUp: number;
        thumbsDown: number;
    };
    gitOrganizationName: string;
    repository: {
        id: string;
        name: string;
    };
    /** Only on issues a security scan opened. */
    source?: string;
    security?: {
        cwe?: string;
        vulnerabilityClass?: string;
        symbol?: string;
        startLine?: number;
        endLine?: number;
        evidence?: IIssueEvidence;
        lastSeenAt?: string;
        candidateFixes?: IIssue['candidateFixes'];
        verifiedFixes?: IIssue['verifiedFixes'];
        fixChecks?: IIssue['fixChecks'];
        /** Other places of the same root cause, folded into this issue. */
        occurrences?: IIssueOccurrence[];
        /** Set when this issue was folded into another as a duplicate. */
        duplicateOf?: string;
        /** Why a person dismissed it, and until when. */
        dismissal?: IIssue['dismissal'];
        /** Who said it makes sense, and whether the caller is one of them. */
        agreement?: { mine: boolean; by: string[] };
    };
    owner?: IIssueOwner;
}

export interface IContributingSuggestion {
    id: string;
    prNumber: number;
    prAuthor: {
        id: string;
        name: string;
    };
    suggestionContent?: string;
    oneSentenceSummary?: string;
    relevantFile?: string;
    language?: string;
    existingCode?: string;
    improvedCode?: string;
    startLine?: number;
    endLine?: number;
    brokenKodyRulesIds?: string[];
}

export interface IRepositoryToIssues {
    id: string;
    name: string;
    full_name: string;
    platform: PlatformType;
    url?: string;
    /** The Git instance (repositoryHost); set on security-scan findings. */
    host?: string;
}

export type contextToGenerateIssues = {
    organizationAndTeamData: OrganizationAndTeamData;
    repository: IRepositoryToIssues;
    pullRequest: any;
    prFiles?: any[];
};

export interface IRepresentativeSuggestion {
    id: string;
    language: string;
    relevantFile: string;
    suggestionContent: string;
    existingCode: string;
    improvedCode: string;
    oneSentenceSummary: string;
}
