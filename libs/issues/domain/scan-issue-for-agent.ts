import {
    findingReadiness,
    guardFindingDescription,
    type FindingReadiness,
} from '@libs/security-scan/domain/fix-queue';

import { IssueSource, type IIssue } from './interfaces/issues.interface';
import { readerCheckForReader } from './reader-check';

/** What a deep scan issue carries to an agent once its readiness is applied. */
export type IssueForAgent = Partial<IIssue> & {
    /** Deep scan only: how ready the finding is to act on. */
    readiness?: FindingReadiness;
};

/**
 * An issue as an agent may read it, by the same rules the app and the
 * copy-fix prompt apply (see findingReadiness). A code-review issue is
 * returned as it is. A deep scan finding that is blocked carries only where
 * it is and its open question, never its title, description, evidence or
 * places; any other keeps its text, with a fix that cannot be undone shown
 * as the check-first step unless the finding is proven.
 */
export function issueForAgent<T extends Partial<IIssue>>(
    issue: T,
): T | IssueForAgent {
    if (!issue || issue.source !== IssueSource.SECURITY_SCAN) return issue;
    const place = {
        vulnerabilityClass: issue.vulnerabilityClass,
        filePath: issue.filePath,
        startLine: issue.startLine,
    };
    const readiness = findingReadiness(issue.evidence, place);
    if (readiness.tier === 'blocked') {
        const question = readiness.question ?? '';
        // A list of what is kept, not of what is dropped: a field added to
        // the issue later stays out until it is named here.
        return {
            uuid: issue.uuid,
            organizationId: issue.organizationId,
            source: issue.source,
            status: issue.status,
            severity: issue.severity,
            label: issue.label,
            language: issue.language,
            repository: issue.repository,
            filePath: issue.filePath,
            startLine: issue.startLine,
            endLine: issue.endLine,
            vulnerabilityClass: issue.vulnerabilityClass,
            owner: issue.owner,
            createdAt: issue.createdAt,
            updatedAt: issue.updatedAt,
            lastSeenAt: issue.lastSeenAt,
            lastSeenCommitSha: issue.lastSeenCommitSha,
            title: question,
            description: `${question} Its report is not shown until the evidence is there: read the code at this place first, and change nothing unless you confirm the problem in the code.`,
            readiness,
        } as IssueForAgent;
    }
    const readerCheck = readerCheckForReader(issue.evidence?.readerCheck, {
        lastSeenCommitSha: issue.lastSeenCommitSha,
    });
    return {
        ...issue,
        ...(issue.description !== undefined
            ? {
                  description: guardFindingDescription(
                      issue.description,
                      readiness,
                      { filePath: issue.filePath, startLine: issue.startLine },
                  ),
              }
            : {}),
        ...(issue.evidence
            ? {
                  evidence: {
                      ...issue.evidence,
                      ...(readerCheck ? { readerCheck } : {}),
                  },
              }
            : {}),
        readiness,
    };
}
