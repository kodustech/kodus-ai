import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

import { PullRequestsService } from './pullRequests.service';

// GitLab webhooks redact the author's email, so the author is looked up by
// name on GitLab; the lookup finds no one when GitLab refuses the credential.
describe('PullRequestsService.extractUser: an author the git host cannot look up', () => {
    const organizationAndTeamData = {
        organizationId: 'org-1',
        teamId: 'team-1',
    };
    const webhookAuthor = {
        id: 4242,
        username: 'dev-user',
        name: 'Dev User',
        email: '[REDACTED]',
    };

    const serviceWith = (found: unknown) => {
        const codeManagement = {
            getUserByEmailOrName: jest.fn().mockResolvedValue(found),
        };
        const service = new PullRequestsService(
            {} as any,
            codeManagement as any,
        );
        return { service, codeManagement };
    };

    it('keeps the author the webhook names', async () => {
        const { service, codeManagement } = serviceWith(null);

        const user = await service.extractUser(
            webhookAuthor,
            organizationAndTeamData,
            PlatformType.GITLAB,
            5,
        );

        expect(codeManagement.getUserByEmailOrName).toHaveBeenCalled();
        expect(user).toEqual({
            id: '4242',
            username: 'dev-user',
            name: 'Dev User',
            email: null,
        });
    });

    it('uses the account the host finds', async () => {
        const { service } = serviceWith({
            id: 77,
            username: 'found-user',
            name: 'Found User',
            email: 'found@example.test',
        });

        const user = await service.extractUser(
            webhookAuthor,
            organizationAndTeamData,
            PlatformType.GITLAB,
            5,
        );

        expect(user).toEqual({
            id: '77',
            username: 'found-user',
            name: 'Found User',
            email: 'found@example.test',
        });
    });
});
