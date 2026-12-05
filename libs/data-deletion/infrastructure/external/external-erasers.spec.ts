import { LangfuseTracesEraser } from './langfuse-traces.eraser';
import { PostHogPersonsEraser } from './posthog-persons.eraser';
import { ResendContactsEraser } from './resend-contacts.eraser';

const json = (body: unknown, status = 200) => ({
    ok: status < 400,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
});

const config = (values: Record<string, string>) => ({
    get: (key: string) => values[key],
});

const users = [
    { uuid: 'u1', email: 'a@example.com' },
    { uuid: 'u2', email: 'b@example.com' },
];

describe('PostHogPersonsEraser', () => {
    it("deletes each user's person, found by distinct id", async () => {
        const fetch = jest.fn(async (url: string, init?: any) => {
            if (!init?.method || init.method === 'GET') {
                return json({
                    results: url.includes('u1') ? [{ id: 'p1' }] : [],
                });
            }
            return json({}, 204);
        });
        const eraser = new PostHogPersonsEraser(
            config({
                API_POSTHOG_PERSONAL_API_KEY: 'phx',
                API_POSTHOG_PROJECT_ID: '42',
            }) as any,
            fetch as any,
        );

        await expect(
            eraser.eraseOrganization({ organizationId: 'org-1', users }),
        ).resolves.toEqual({
            processor: 'posthog',
            status: 'purged',
            count: 1,
        });
        expect(fetch).toHaveBeenCalledWith(
            'https://us.posthog.com/api/projects/42/persons/p1/',
            expect.objectContaining({ method: 'DELETE' }),
        );
    });

    it('reports itself not configured, deleting nothing, without the personal key', async () => {
        const fetch = jest.fn();
        const eraser = new PostHogPersonsEraser(
            config({}) as any,
            fetch as any,
        );

        await expect(eraser.eraseUser(users[0])).resolves.toEqual({
            processor: 'posthog',
            status: 'not_configured',
            count: 0,
        });
        expect(fetch).not.toHaveBeenCalled();
    });

    it('fails on an API error so the deletion retries', async () => {
        const fetch = jest.fn(async () => json({ detail: 'down' }, 503));
        const eraser = new PostHogPersonsEraser(
            config({
                API_POSTHOG_PERSONAL_API_KEY: 'phx',
                API_POSTHOG_PROJECT_ID: '42',
            }) as any,
            fetch as any,
        );
        await expect(eraser.eraseUser(users[0])).rejects.toThrow(/503/);
    });
});

describe('LangfuseTracesEraser', () => {
    const lf = () =>
        config({
            LANGFUSE_PUBLIC_KEY: 'pk',
            LANGFUSE_SECRET_KEY: 'sk',
            LANGFUSE_BASE_URL: 'https://lf.example',
        }) as any;

    it("finds the organization's traces through v2 observations, page by page, and deletes each once", async () => {
        const fetch = jest.fn(async (url: string, init?: any) => {
            if (init?.method === 'DELETE') return json({ message: 'ok' });
            return url.includes('cursor=c1')
                ? json({ data: [{ id: 'o3', traceId: 't2' }], meta: {} })
                : json({
                      data: [
                          { id: 'o1', traceId: 't1' },
                          { id: 'o2', traceId: 't1' },
                      ],
                      meta: { cursor: 'c1' },
                  });
        });

        await expect(
            new LangfuseTracesEraser(lf(), fetch as any).eraseOrganization({
                organizationId: 'org-1',
                users,
            }),
        ).resolves.toEqual({
            processor: 'langfuse',
            status: 'purged',
            count: 2,
        });

        const listing = fetch.mock.calls[0][0] as string;
        expect(listing).toContain(
            'https://lf.example/api/public/v2/observations?',
        );
        expect(listing).toContain('userId=org-1');
        expect(listing).toContain('limit=1000');
        expect(fetch).toHaveBeenCalledWith(
            'https://lf.example/api/public/traces',
            expect.objectContaining({
                method: 'DELETE',
                body: JSON.stringify({ traceIds: ['t1', 't2'] }),
            }),
        );
    });

    it('deletes nothing when the organization has no traces', async () => {
        const fetch = jest.fn(async () => json({ data: [], meta: {} }));
        await expect(
            new LangfuseTracesEraser(lf(), fetch as any).eraseOrganization({
                organizationId: 'org-1',
                users,
            }),
        ).resolves.toEqual({
            processor: 'langfuse',
            status: 'purged',
            count: 0,
        });
        expect(fetch).toHaveBeenCalledTimes(1);
    });
});

describe('ResendContactsEraser', () => {
    it("removes each user's contact", async () => {
        const remove = jest.fn().mockResolvedValue({ data: {}, error: null });
        const eraser = new ResendContactsEraser({
            getClient: () => ({ contacts: { remove } }),
        } as any);

        await expect(
            eraser.eraseOrganization({ organizationId: 'org-1', users }),
        ).resolves.toEqual({ processor: 'resend', status: 'purged', count: 2 });
        expect(remove).toHaveBeenCalledWith({ email: 'a@example.com' });
    });

    it('treats a contact Resend never had as removed', async () => {
        const remove = jest.fn().mockResolvedValue({
            data: null,
            error: { name: 'not_found', message: 'Contact not found' },
        });
        const eraser = new ResendContactsEraser({
            getClient: () => ({ contacts: { remove } }),
        } as any);

        await expect(eraser.eraseUser(users[0])).resolves.toMatchObject({
            status: 'purged',
            count: 0,
        });
    });
});
