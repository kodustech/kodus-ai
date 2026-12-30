import { BadRequestException } from '@nestjs/common';
import { IssueStatus } from '@libs/core/infrastructure/config/types/general/issues.type';
import { IssueSource } from '@libs/issues/domain/interfaces/issues.interface';
import { UpdateIssuePropertyUseCase } from './update-issue-property.use-case';

const request = {
    user: { uuid: 'u1', email: 'a@x.io', organization: { uuid: 'org' } },
};
function build(issue: object) {
    const issuesService = {
        findById: jest.fn().mockResolvedValue({
            uuid: 'i1',
            organizationId: 'org',
            repository: { id: 'r1' },
            ...issue,
        }),
        updateStatus: jest.fn(async () => ({ uuid: 'i1' })),
    };
    const scanDecisions = { reopen: jest.fn(async () => ({ uuid: 'i1' })) };
    const useCase = new UpdateIssuePropertyUseCase(
        issuesService as never,
        { clearIssuesCache: jest.fn() } as never,
        request as never,
        { ensure: jest.fn() } as never,
        scanDecisions as never,
    );
    return { useCase, issuesService, scanDecisions };
}

// FAILS ON OLD CODE: the shared route set any issue to dismissed, no questions asked.
it('refuses to dismiss a deep scan finding through the shared route', async () => {
    const { useCase, issuesService } = build({
        source: IssueSource.SECURITY_SCAN,
    });
    await expect(
        useCase.execute('i1', 'status', IssueStatus.DISMISSED),
    ).rejects.toThrow(
        new BadRequestException('Choose why this finding is dismissed.'),
    );
    expect(issuesService.updateStatus).not.toHaveBeenCalled();
});

it('still dismisses a code review issue', async () => {
    const { useCase, issuesService } = build({
        source: IssueSource.CODE_REVIEW,
    });
    await useCase.execute('i1', 'status', IssueStatus.DISMISSED);
    expect(issuesService.updateStatus).toHaveBeenCalledWith(
        'i1',
        IssueStatus.DISMISSED,
    );
    const old = build({});
    await old.useCase.execute('i1', 'status', IssueStatus.DISMISSED);
    expect(old.issuesService.updateStatus.mock.calls).toEqual([
        ['i1', IssueStatus.DISMISSED],
    ]);
});

it('reopens a dismissed deep scan finding through the log, with who did it', async () => {
    const { useCase, scanDecisions, issuesService } = build({
        source: IssueSource.SECURITY_SCAN,
        status: IssueStatus.DISMISSED,
    });
    await useCase.execute('i1', 'status', IssueStatus.OPEN);
    expect(scanDecisions.reopen).toHaveBeenCalledWith(
        expect.objectContaining({ uuid: 'i1' }),
        {
            userId: 'u1',
            email: 'a@x.io',
        },
    );
    expect(issuesService.updateStatus).not.toHaveBeenCalled();
});

it('leaves other fields and statuses of a deep scan finding alone', async () => {
    const { useCase, issuesService } = build({
        source: IssueSource.SECURITY_SCAN,
        status: IssueStatus.OPEN,
    });
    await useCase.execute('i1', 'status', IssueStatus.RESOLVED);
    expect(issuesService.updateStatus).toHaveBeenCalledWith(
        'i1',
        IssueStatus.RESOLVED,
    );
});
