import { ExternalStep } from './external.step';

const users = [{ uuid: 'u1', email: 'a@example.com' }];

function make(erasers: any[]) {
    const dataSource = { query: jest.fn().mockResolvedValue(users) };
    return new ExternalStep(dataSource as any, erasers);
}
const ctx = () =>
    ({
        deletionId: 'del-1',
        organizationId: 'org-1',
        steps: {},
        report: {},
        checkpoint: jest.fn(),
    }) as any;

describe('ExternalStep', () => {
    it('erases the organization from every processor, with its users, and reports what each kept', async () => {
        const posthog = {
            processor: 'posthog',
            eraseOrganization: jest
                .fn()
                .mockResolvedValue({
                    processor: 'posthog',
                    status: 'not_configured',
                    count: 0,
                }),
        };
        const langfuse = {
            processor: 'langfuse',
            eraseOrganization: jest
                .fn()
                .mockResolvedValue({
                    processor: 'langfuse',
                    status: 'purged',
                    count: 12,
                }),
        };
        const context = ctx();

        await expect(
            make([posthog, langfuse]).run(context),
        ).resolves.toMatchObject({ status: 'done' });

        expect(langfuse.eraseOrganization).toHaveBeenCalledWith({
            organizationId: 'org-1',
            users,
        });
        expect(context.report.external).toEqual([
            { processor: 'posthog', status: 'not_configured', count: 0 },
            { processor: 'langfuse', status: 'purged', count: 12 },
        ]);
    });

    it('fails, to retry, when a processor fails, after trying the others', async () => {
        const failing = {
            processor: 'posthog',
            eraseOrganization: jest
                .fn()
                .mockRejectedValue(new Error('PostHog 503')),
        };
        const ok = {
            processor: 'resend',
            eraseOrganization: jest
                .fn()
                .mockResolvedValue({
                    processor: 'resend',
                    status: 'purged',
                    count: 1,
                }),
        };

        await expect(make([failing, ok]).run(ctx())).rejects.toThrow(
            'PostHog 503',
        );
        expect(ok.eraseOrganization).toHaveBeenCalled();
    });
});
