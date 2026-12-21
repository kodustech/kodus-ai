import { scanNotice } from './deep-scan';

it('leads a completed scan with how many counts went up since the last one', () => {
    const base = { scanId: 's', repoName: 'o/r', scheduled: true };
    expect(scanNotice('completed', { ...base, wentUp: 2 }).guidance).toBe(
        '2 counts of things to fix went up since the last scan. The results are ready to review in Kodus.',
    );
    expect(scanNotice('completed', base).guidance).toBe(
        'The results are ready to review in Kodus.',
    );
});

it('names the owners of new findings in the app, never in the email', () => {
    const notice = scanNotice('completed', {
        scanId: 's',
        repoName: 'o/r',
        scheduled: false,
        owners: [
            { name: 'alice', count: 2 },
            { name: '@acme/platform', count: 1 },
        ],
    });
    expect(notice.body).toContain(
        'New findings by owner: alice 2, @acme/platform 1.',
    );
    expect(notice.guidance).not.toContain('alice');
});

describe('a notice to the owner of new findings', () => {
    const owned = {
        scanId: 's 1',
        repoName: 'o/r',
        scheduled: true,
        owner: 'alice',
        total: 4,
        tiers: { proven: 1, assumes: 1, questions: 2 },
        lines: [
            'At src/a.ts:1, private data may reach someone who should not see it. How sure: proven. Next step: open it in Kodus and apply its fix.',
            'Open question: at src/b.ts:2, can input run as code or as part of a query (injection)? The independent check could not judge it. Next step: open it in Kodus and confirm or dismiss it.',
        ],
    };

    it('emails the counts and the link, and no finding line', () => {
        const notice = scanNotice('owned', owned);
        expect(notice.guidance).toBe(
            '4 new findings in files you own or last changed (as alice): 1 proven, 1 holding under one assumption, 2 open questions. Open them in Kodus to see what can happen and the next step.',
        );
        expect(notice.guidance).not.toContain('src/');
        expect(notice.ctaUrl).toBe('/deep-scan?view=findings&scan=s%201');
    });

    it('counts a finding proven before its code changed apart from proven and open questions', () => {
        const notice = scanNotice('owned', {
            ...owned,
            total: 3,
            tiers: { proven: 1, assumes: 0, questions: 1, recheck: 1 },
        });
        expect(notice.guidance).toBe(
            '3 new findings in files you own or last changed (as alice): 1 proven, 1 to check again because the code changed after it was proven, 1 open question. Open them in Kodus to see what can happen and the next step.',
        );
    });

    it('shows each line in the app, and how many more are in Kodus', () => {
        const notice = scanNotice('owned', owned);
        expect(notice.body).toContain(owned.lines[0]);
        expect(notice.body).toContain(owned.lines[1]);
        expect(notice.body).toMatch(/2 more in Kodus\.$/);
    });

    it('opens the one finding when there is only one', () => {
        expect(
            scanNotice('owned', { ...owned, total: 1, issueId: 'i-1' }).ctaUrl,
        ).toBe('/deep-scan?view=findings&peek=i-1&scan=s%201');
    });
});
