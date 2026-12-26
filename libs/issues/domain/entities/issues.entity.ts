import { Entity } from '@libs/core/domain/interfaces/entity';
import { IssueStatus } from '@libs/core/infrastructure/config/types/general/issues.type';
import { LabelType } from '@libs/common/utils/codeManagement/labels';
import { SeverityLevel } from '@libs/common/utils/enums/severityLevel.enum';
import {
    IContributingSuggestion,
    IRepositoryToIssues,
} from '@libs/issues/domain/interfaces/kodyIssuesManagement.interface';

import {
    IIssue,
    IIssueEvidence,
    IIssueOccurrence,
    IIssueOwner,
    IssueSource,
} from '../interfaces/issues.interface';

export class IssuesEntity implements Entity<IIssue> {
    public uuid?: string;
    public title: string;
    public description: string;
    public filePath: string;
    public language: string;
    public label: LabelType;
    public severity: SeverityLevel;
    public contributingSuggestions: IContributingSuggestion[];
    public status: IssueStatus;
    public repository: IRepositoryToIssues;
    public organizationId: string;
    public createdAt: string;
    public updatedAt: string;
    public owner?: IIssueOwner;
    public reporter?: {
        gitId: string;
        username: string;
    };
    public source?: IssueSource;
    public fingerprint?: string;
    public cwe?: string;
    public vulnerabilityClass?: string;
    public symbol?: string;
    public startLine?: number;
    public endLine?: number;
    public evidence?: IIssueEvidence;
    public lastSeenScanId?: string;
    public lastSeenCommitSha?: string;
    public candidateFixes?: IIssue['candidateFixes'];
    public verifiedFixes?: IIssue['verifiedFixes'];
    public fixChecks?: IIssue['fixChecks'];
    public lastSeenAt?: string;
    public resolvedAt?: string;
    public lastMissedScanId?: string;
    public occurrences?: IIssueOccurrence[];
    public fingerprintAliases?: string[];
    public duplicateOf?: string;
    public dismissal?: IIssue['dismissal'];
    public agreements?: IIssue['agreements'];

    constructor(issue: IIssue) {
        this.uuid = issue.uuid;
        this.title = issue.title;
        this.description = issue.description;
        this.filePath = issue.filePath;
        this.language = issue.language;
        this.label = issue.label;
        this.severity = issue.severity;
        this.contributingSuggestions = issue.contributingSuggestions;
        this.status = issue.status;
        this.repository = issue.repository;
        this.organizationId = issue.organizationId;
        this.createdAt = issue.createdAt;
        this.updatedAt = issue.updatedAt;
        this.owner = issue.owner;
        this.reporter = issue.reporter;
        this.source = issue.source;
        this.fingerprint = issue.fingerprint;
        this.cwe = issue.cwe;
        this.vulnerabilityClass = issue.vulnerabilityClass;
        this.symbol = issue.symbol;
        this.startLine = issue.startLine;
        this.endLine = issue.endLine;
        this.evidence = issue.evidence;
        this.lastSeenScanId = issue.lastSeenScanId;
        this.lastSeenCommitSha = issue.lastSeenCommitSha;
        this.lastSeenAt = issue.lastSeenAt;
        this.candidateFixes = issue.candidateFixes;
        this.verifiedFixes = issue.verifiedFixes;
        this.fixChecks = issue.fixChecks;
        this.resolvedAt = issue.resolvedAt;
        this.lastMissedScanId = issue.lastMissedScanId;
        this.occurrences = issue.occurrences;
        this.fingerprintAliases = issue.fingerprintAliases;
        this.duplicateOf = issue.duplicateOf;
        this.dismissal = issue.dismissal;
        this.agreements = issue.agreements;
    }

    public static create(issue: IIssue): IssuesEntity {
        return new IssuesEntity(issue);
    }

    toJson(): IIssue {
        return {
            uuid: this.uuid,
            title: this.title,
            description: this.description,
            filePath: this.filePath,
            language: this.language,
            label: this.label,
            severity: this.severity,
            contributingSuggestions: this.contributingSuggestions,
            status: this.status,
            repository: this.repository,
            organizationId: this.organizationId,
            createdAt: this.createdAt,
            updatedAt: this.updatedAt,
            owner: this.owner,
            reporter: this.reporter,
            source: this.source,
            fingerprint: this.fingerprint,
            cwe: this.cwe,
            vulnerabilityClass: this.vulnerabilityClass,
            symbol: this.symbol,
            startLine: this.startLine,
            endLine: this.endLine,
            evidence: this.evidence,
            lastSeenScanId: this.lastSeenScanId,
            lastSeenCommitSha: this.lastSeenCommitSha,
            lastSeenAt: this.lastSeenAt,
            candidateFixes: this.candidateFixes,
            verifiedFixes: this.verifiedFixes,
            fixChecks: this.fixChecks,
            resolvedAt: this.resolvedAt,
            occurrences: this.occurrences,
            fingerprintAliases: this.fingerprintAliases,
            duplicateOf: this.duplicateOf,
            dismissal: this.dismissal,
            agreements: this.agreements,
        };
    }

    toObject(): IIssue {
        return {
            uuid: this.uuid,
            title: this.title,
            description: this.description,
            filePath: this.filePath,
            language: this.language,
            label: this.label,
            severity: this.severity,
            contributingSuggestions: this.contributingSuggestions,
            status: this.status,
            repository: this.repository,
            organizationId: this.organizationId,
            createdAt: this.createdAt,
            updatedAt: this.updatedAt,
            owner: this.owner,
            reporter: this.reporter,
            source: this.source,
            fingerprint: this.fingerprint,
            cwe: this.cwe,
            vulnerabilityClass: this.vulnerabilityClass,
            symbol: this.symbol,
            startLine: this.startLine,
            endLine: this.endLine,
            evidence: this.evidence,
            lastSeenScanId: this.lastSeenScanId,
            lastSeenCommitSha: this.lastSeenCommitSha,
            lastSeenAt: this.lastSeenAt,
            candidateFixes: this.candidateFixes,
            verifiedFixes: this.verifiedFixes,
            fixChecks: this.fixChecks,
            resolvedAt: this.resolvedAt,
            occurrences: this.occurrences,
            fingerprintAliases: this.fingerprintAliases,
            duplicateOf: this.duplicateOf,
            dismissal: this.dismissal,
            agreements: this.agreements,
        };
    }
}
