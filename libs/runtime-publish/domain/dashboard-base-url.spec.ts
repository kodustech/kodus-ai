import { dashboardBaseUrl } from './dashboard-base-url';

describe('dashboardBaseUrl', () => {
    it('keeps a public URL', () => {
        expect(dashboardBaseUrl(' https://app.kodus.io ')).toEqual({ url: 'https://app.kodus.io' });
        expect(dashboardBaseUrl('http://203.0.113.7:3000')).toEqual({ url: 'http://203.0.113.7:3000' });
    });

    it.each(['http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000', 'http://0.0.0.0:3000', 'http://web.localhost'])(
        'drops the loopback %s with a reason',
        (raw) => {
            const r = dashboardBaseUrl(raw);
            expect(r.url).toBe('');
            expect(r.problem).toMatch(/loopback/);
        },
    );

    it('drops an unset or malformed value with a reason', () => {
        expect(dashboardBaseUrl(undefined)).toEqual({ url: '', problem: expect.stringMatching(/empty/) });
        expect(dashboardBaseUrl('not a url')).toEqual({ url: '', problem: expect.stringMatching(/not a URL/) });
    });
});
