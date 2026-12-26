import { scanNotice } from './deep-scan';

const base = { scanId: 's1', repoName: 'org/app', scheduled: true };

describe('a completed scan that found new cloud problems', () => {
    it('says so in the title and opens the cloud page', () => {
        const n = scanNotice('completed', { ...base, cloudNew: 2 });
        expect(n.title).toBe('New serious problem in your cloud');
        expect(n.guidance).toContain('2 serious cloud problems are new');
        expect(n.ctaUrl).toBe('/deep-scan?view=cloud&scan=s1');
    });
    it('changes nothing when the cloud has no news', () => {
        const n = scanNotice('completed', base);
        expect(n.title).toBe('Deep Scan completed');
        expect(n.ctaUrl).toBe('/deep-scan?scan=s1');
    });
});
