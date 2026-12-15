import { NotificationConsumer } from './notification.consumer';

jest.mock(
    '@libs/notifications/application/notification-dispatcher.service',
    () => ({
        NotificationDispatcherService: class {},
    }),
);
jest.mock('../../application/notification-dispatcher.service', () => ({
    NotificationDispatcherService: class {},
}));

function make(deleting: boolean) {
    const dispatcher = { dispatch: jest.fn().mockResolvedValue(undefined) };
    const consumer = new NotificationConsumer(dispatcher as any);
    (consumer as any).deletionGuard = {
        isDeleting: jest.fn().mockResolvedValue(deleting),
    };
    return { consumer, dispatcher };
}

describe('NotificationConsumer and deleting organizations', () => {
    it('drops a notification of an organization being deleted', async () => {
        const { consumer, dispatcher } = make(true);
        await consumer.handleNotification({
            payload: { event: 'x', organizationId: 'org-gone' },
        } as any);
        expect(dispatcher.dispatch).not.toHaveBeenCalled();
    });

    it('dispatches for a live organization', async () => {
        const { consumer, dispatcher } = make(false);
        await consumer.handleNotification({
            payload: { event: 'x', organizationId: 'org-live' },
        } as any);
        expect(dispatcher.dispatch).toHaveBeenCalled();
    });
});
