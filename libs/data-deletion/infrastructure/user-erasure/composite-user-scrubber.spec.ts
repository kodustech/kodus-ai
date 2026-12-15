import { CompositeUserScrubber } from './composite-user-scrubber';

describe('CompositeUserScrubber', () => {
    const user = {
        userId: 'u1',
        email: 'a@example.com',
        organizationId: 'org-1',
    };

    it("scrubs Mongo and erases the user's person in every processor", async () => {
        const mongo = { scrubUser: jest.fn().mockResolvedValue(undefined) };
        const posthog = { eraseUser: jest.fn().mockResolvedValue({}) };
        await new CompositeUserScrubber(mongo as any, [
            posthog as any,
        ]).scrubUser(user);
        expect(mongo.scrubUser).toHaveBeenCalledWith(user);
        expect(posthog.eraseUser).toHaveBeenCalledWith({
            uuid: 'u1',
            email: 'a@example.com',
        });
    });

    it('tries everything, then reports the first failure', async () => {
        const mongo = {
            scrubUser: jest.fn().mockRejectedValue(new Error('mongo down')),
        };
        const resend = { eraseUser: jest.fn().mockResolvedValue({}) };
        await expect(
            new CompositeUserScrubber(mongo as any, [resend as any]).scrubUser(
                user,
            ),
        ).rejects.toThrow('mongo down');
        expect(resend.eraseUser).toHaveBeenCalled();
    });
});
