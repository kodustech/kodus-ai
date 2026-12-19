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
