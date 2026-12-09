import { DELETED_USER_LABEL } from '@libs/data-deletion/domain/deleted-user-label';

import { MongoUserScrubber } from './mongo-user-scrubber';

function fakeConnection() {
    const collections = new Map<
        string,
        {
            deleteMany: jest.Mock;
            updateMany: jest.Mock;
            updateOne: jest.Mock;
            find: jest.Mock;
        }
    >();
    const documents: Record<string, unknown[]> = {};
    const connection = {
        collection: jest.fn((name: string) => {
            if (!collections.has(name)) {
                collections.set(name, {
                    deleteMany: jest
                        .fn()
                        .mockResolvedValue({ deletedCount: 1 }),
                    updateMany: jest
                        .fn()
                        .mockResolvedValue({ modifiedCount: 1 }),
                    updateOne: jest
                        .fn()
                        .mockResolvedValue({ modifiedCount: 1 }),
                    find: jest.fn(() => ({
                        async *[Symbol.asyncIterator]() {
                            yield* documents[name] ?? [];
                        },
                    })),
                });
            }
            return collections.get(name);
        }),
    };
    return { connection, collections, documents };
}

const user = {
    userId: 'user-1',
    email: 'dev@example.com',
    organizationId: 'org-1',
};

describe('MongoUserScrubber', () => {
    it("deletes the user's Kody Rule likes", async () => {
        const { connection, collections } = fakeConnection();
        await new MongoUserScrubber(connection as any).scrubUser(user);

        expect(collections.get('ruleLikes').deleteMany).toHaveBeenCalledWith({
            userId: 'user-1',
        });
    });

    it('keeps the audit events but drops the email of the user who made them', async () => {
        const { connection, collections } = fakeConnection();
        await new MongoUserScrubber(connection as any).scrubUser(user);

        expect(
            collections.get('codeReviewSettingsLog').updateMany,
        ).toHaveBeenCalledWith(
            { 'organizationId': 'org-1', 'userInfo.userId': 'user-1' },
            { $set: { 'userInfo.userEmail': DELETED_USER_LABEL } },
        );
    });

    it('rewrites the email wherever an audit entry names the user, and nothing else', async () => {
        const { connection, collections, documents } = fakeConnection();
        documents['codeReviewSettingsLog'] = [
            {
                _id: 'log-1',
                changedData: [
                    {
                        actionDescription: 'User Role Changed',
                        previousValue: { role: 'contributor' },
                        currentValue: {
                            role: 'owner',
                            targetUserEmail: 'DEV@example.com',
                        },
                        description:
                            'User admin@example.com changed role of "dev@example.com" from Contributor to Owner',
                    },
                ],
            },
        ];

        await new MongoUserScrubber(connection as any).scrubUser(user);

        const logs = collections.get('codeReviewSettingsLog');
        expect(logs.find).toHaveBeenCalledWith(
            {
                'organizationId': 'org-1',
                'changedData.description': {
                    $regex: 'dev@example\\.com',
                    $options: 'i',
                },
            },
            { projection: { changedData: 1 } },
        );
        expect(logs.updateOne).toHaveBeenCalledWith(
            { _id: 'log-1' },
            {
                $set: {
                    changedData: [
                        {
                            actionDescription: 'User Role Changed',
                            previousValue: { role: 'contributor' },
                            currentValue: {
                                role: 'owner',
                                targetUserEmail: DELETED_USER_LABEL,
                            },
                            description: `User admin@example.com changed role of "${DELETED_USER_LABEL}" from Contributor to Owner`,
                        },
                    ],
                },
            },
        );
    });

    it('keeps scans and schedules but drops the email of the user who started them', async () => {
        const { connection, collections } = fakeConnection();
        await new MongoUserScrubber(connection as any).scrubUser(user);

        expect(
            collections.get('security_scans').updateMany,
        ).toHaveBeenCalledWith(
            { 'organizationId': 'org-1', 'requestedBy.userId': 'user-1' },
            { $unset: { 'requestedBy.email': '' } },
        );
        expect(
            collections.get('security_scan_schedules').updateMany,
        ).toHaveBeenCalledWith(
            { 'organizationId': 'org-1', 'createdBy.userId': 'user-1' },
            { $unset: { 'createdBy.email': '' } },
        );
    });

    it('runs every scrub even when one fails, then reports the failure', async () => {
        const { connection, collections } = fakeConnection();
        connection
            .collection('ruleLikes')
            .deleteMany.mockRejectedValue(new Error('mongo down'));

        await expect(
            new MongoUserScrubber(connection as any).scrubUser(user),
        ).rejects.toThrow('mongo down');
        expect(
            collections.get('codeReviewSettingsLog').updateMany,
        ).toHaveBeenCalled();
        expect(collections.get('security_scans').updateMany).toHaveBeenCalled();
    });
});
