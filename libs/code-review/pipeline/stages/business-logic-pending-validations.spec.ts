import {
    PendingBusinessLogicValidations,
    type SettledValidation,
} from './business-logic-pending-validations';

const published: SettledValidation = {
    published: { kind: 'skipped', reason: 'no_reference', message: '' },
};

describe('PendingBusinessLogicValidations (#2747)', () => {
    afterEach(() => jest.useRealTimers());

    it('hands a review the validation it started, once', async () => {
        const pending = new PendingBusinessLogicValidations();
        const id = pending.add(Promise.resolve(published));

        await expect(pending.take(id)).resolves.toBe(published);
        await expect(pending.take(id)).resolves.toBeUndefined();
    });

    it('keeps a finished validation for a review that is still running after two hours', async () => {
        jest.useFakeTimers({ now: new Date('2026-12-01T10:00:00Z') });
        const pending = new PendingBusinessLogicValidations();
        const slowReview = pending.add(Promise.resolve(published));
        await Promise.resolve();
        await Promise.resolve();

        jest.setSystemTime(new Date('2026-12-01T12:30:00Z'));
        pending.add(Promise.resolve(published));

        await expect(pending.take(slowReview)).resolves.toBe(published);
    });

    it('drops a validation no review came back for, once no review could still be running', async () => {
        jest.useFakeTimers({ now: new Date('2026-12-01T10:00:00Z') });
        const pending = new PendingBusinessLogicValidations();
        const abandoned = pending.add(Promise.resolve(published));
        await Promise.resolve();
        await Promise.resolve();

        jest.setSystemTime(new Date('2026-12-01T13:30:00Z'));
        pending.add(Promise.resolve(published));

        await expect(pending.take(abandoned)).resolves.toBeUndefined();
    });

    it('settles a validation that never ends as failed once the review waited long enough', async () => {
        jest.useFakeTimers();
        const pending = new PendingBusinessLogicValidations();
        const hung = pending.add(new Promise<SettledValidation>(() => {}));

        const settled = pending.take(hung, { waitAtMostMs: 15 * 60_000 });
        jest.advanceTimersByTime(15 * 60_000);

        await expect(settled).resolves.toMatchObject({
            failed: expect.objectContaining({
                message: expect.stringContaining('did not end within 15 min'),
            }),
        });
        await expect(pending.take(hung)).resolves.toBeUndefined();
    });

    it('returns what a validation published when it ends within the wait', async () => {
        jest.useFakeTimers();
        const pending = new PendingBusinessLogicValidations();
        const id = pending.add(Promise.resolve(published));

        await expect(pending.take(id, { waitAtMostMs: 60_000 })).resolves.toBe(
            published,
        );
    });

    it('forgets a validation that hung for longer than any review runs', async () => {
        jest.useFakeTimers({ now: new Date('2026-12-01T10:00:00Z') });
        const pending = new PendingBusinessLogicValidations();
        const hung = pending.add(new Promise<SettledValidation>(() => {}));

        jest.setSystemTime(new Date('2026-12-01T13:30:00Z'));
        pending.add(Promise.resolve(published));

        await expect(pending.take(hung)).resolves.toBeUndefined();
    });
});
