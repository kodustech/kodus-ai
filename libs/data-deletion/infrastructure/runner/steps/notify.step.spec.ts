import { NotifyStep, RESEND_IDEMPOTENCY_MS } from './notify.step';

const logger = {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
};
jest.mock('@libs/core/log/logger', () => ({ createLogger: () => logger }));

const now = new Date('2026-12-05T12:00:00Z');
const recipient = {
    email: 'owner@example.com',
    organizationName: 'Example',
    expiresAt: new Date('2026-12-30T00:00:00Z'),
};

function make(opts: { recipient?: any; found?: string | undefined } = {}) {
    const repository = {
        recipient: jest
            .fn()
            .mockResolvedValue(
                'recipient' in opts ? opts.recipient : recipient,
            ),
        deleteRecipient: jest.fn().mockResolvedValue(undefined),
    };
    const email = {
        sendOrganizationDeletionCompleted: jest
            .fn()
            .mockResolvedValue({ id: 'email-1' }),
    };
    const sent = { find: jest.fn().mockResolvedValue(opts.found) };
    const step = new NotifyStep(
        repository as any,
        email as any,
        sent as any,
        () => now,
    );
    return { step, repository, email, sent };
}

const ctx = (data?: Record<string, unknown>) => {
    const saved: Record<string, unknown>[] = [];
    return {
        saved,
        context: {
            deletionId: 'del-1',
            organizationId: 'org-1',
            state: data ? { status: 'waiting', data } : undefined,
            steps: {},
            report: {
                manualCleanup: [{ provider: 'GITLAB', target: 'acme/one' }],
                external: [
                    {
                        processor: 'posthog',
                        status: 'not_configured',
                        count: 0,
                    },
                ],
            },
            checkpoint: jest.fn(async (d: Record<string, unknown>) => {
                saved.push(d);
                return true;
            }),
        } as any,
    };
};

describe('NotifyStep', () => {
    beforeEach(() => jest.clearAllMocks());

    it('records the attempt, sends once, records the email id, then deletes the recipient', async () => {
        const { step, email, repository } = make();
        const { context, saved } = ctx();

        await expect(step.run(context)).resolves.toMatchObject({
            status: 'done',
        });

        expect(saved[0]).toEqual({ attemptedAt: now.toISOString() });
        expect(email.sendOrganizationDeletionCompleted).toHaveBeenCalledWith(
            'owner@example.com',
            'del-1',
            expect.objectContaining({
                organizationName: 'Example',
                manualCleanup: [{ provider: 'GITLAB', target: 'acme/one' }],
                retained: expect.arrayContaining([
                    expect.objectContaining({
                        what: expect.stringMatching(/PostHog/),
                    }),
                ]),
            }),
        );
        expect(saved[1]).toEqual({ emailId: 'email-1' });
        expect(repository.deleteRecipient).toHaveBeenCalledWith('del-1');
    });

    it("within Resend's 24-hour window, a restart sends again under the same key", async () => {
        const { step, email, sent } = make();
        const { context } = ctx({
            attemptedAt: new Date(now.getTime() - 3_600_000).toISOString(),
        });

        await step.run(context);

        expect(sent.find).not.toHaveBeenCalled();
        expect(email.sendOrganizationDeletionCompleted).toHaveBeenCalledTimes(
            1,
        );
    });

    it('past the window with no recorded id, finds the email Resend accepted and does not send it twice', async () => {
        const { step, email, sent, repository } = make({
            found: 'email-earlier',
        });
        const attemptedAt = new Date(
            now.getTime() - RESEND_IDEMPOTENCY_MS - 60_000,
        );
        const { context, saved } = ctx({
            attemptedAt: attemptedAt.toISOString(),
        });

        await expect(step.run(context)).resolves.toMatchObject({
            status: 'done',
        });

        expect(sent.find).toHaveBeenCalledWith({
            to: 'owner@example.com',
            since: attemptedAt,
            deletionId: 'del-1',
        });
        expect(email.sendOrganizationDeletionCompleted).not.toHaveBeenCalled();
        expect(saved).toContainEqual({ emailId: 'email-earlier' });
        expect(repository.deleteRecipient).toHaveBeenCalled();
    });

    it('past the window, sends once more when Resend has no trace of it', async () => {
        const { step, email } = make({ found: undefined });
        const { context } = ctx({
            attemptedAt: new Date(
                now.getTime() - RESEND_IDEMPOTENCY_MS - 60_000,
            ).toISOString(),
        });

        await step.run(context);

        expect(email.sendOrganizationDeletionCompleted).toHaveBeenCalledTimes(
            1,
        );
    });

    it('finishes a send whose id was recorded before a crash, without sending again', async () => {
        const { step, email, repository } = make();
        const { context } = ctx({
            attemptedAt: now.toISOString(),
            emailId: 'email-1',
        });

        await expect(step.run(context)).resolves.toMatchObject({
            status: 'done',
        });

        expect(email.sendOrganizationDeletionCompleted).not.toHaveBeenCalled();
        expect(repository.deleteRecipient).toHaveBeenCalledWith('del-1');
    });

    it('deletes a recipient past its window unsent, and raises an incident', async () => {
        const { step, email, repository } = make({
            recipient: { ...recipient, expiresAt: new Date(now.getTime() - 1) },
        });

        await expect(step.run(ctx().context)).resolves.toMatchObject({
            status: 'done',
        });

        expect(email.sendOrganizationDeletionCompleted).not.toHaveBeenCalled();
        expect(repository.deleteRecipient).toHaveBeenCalledWith('del-1');
        expect(logger.error).toHaveBeenCalledWith(
            expect.objectContaining({
                message: expect.stringMatching(/not sent/i),
            }),
        );
    });

    it('has nothing to do once the recipient is gone', async () => {
        const { step, email } = make({ recipient: undefined });
        await expect(step.run(ctx().context)).resolves.toMatchObject({
            status: 'done',
        });
        expect(email.sendOrganizationDeletionCompleted).not.toHaveBeenCalled();
    });
});
