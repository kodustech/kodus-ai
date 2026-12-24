import { randomBytes } from 'crypto';

import { evidenceImageTokenHash, type ScreenshotPair } from '../domain/evidence-image-link';
import { InMemoryEvidenceImageLinkStore } from '../testing';
import { type BrowserScreenshotReader, EvidenceImageMinter, mintEvidenceImageToken } from './evidence-images';

const ORG_A = 'org-a';
const RUN = 'run-1';
const BASE_STEP = '11111111-1111-4111-8111-111111111111';
const PR_STEP = '22222222-2222-4222-8222-222222222222';
const API = 'https://api.kodus.test';
const NOW = new Date('2026-12-08T12:00:00.000Z');
const REQUESTED = '2026-12-08T11:50:00.000Z';

class FakeScreenshots implements BrowserScreenshotReader {
    readonly calls: Array<{ scope: { organizationId: string; runId: string }; probeIds: readonly string[] }> = [];
    constructor(private readonly pairs: Record<string, ScreenshotPair>) {}
    async pairsOf(scope: { organizationId: string; runId: string }, probeIds: readonly string[]) {
        this.calls.push({ scope, probeIds });
        return new Map(Object.entries(this.pairs).filter(([id]) => probeIds.includes(id)));
    }
}

const pair: ScreenshotPair = { base: { stepId: BASE_STEP, type: 'screenshot-1' }, pr: { stepId: PR_STEP, type: 'screenshot-1' } };
const tokenOf = (url: string | undefined) => url?.split('/').pop() ?? '';

describe('EvidenceImageMinter', () => {
    it('mints one 256-bit crypto-random token per image, stores its hash with the exact key, and returns the public URLs', async () => {
        const store = new InMemoryEvidenceImageLinkStore();
        const random = jest.fn((n: number) => randomBytes(n));
        const minter = new EvidenceImageMinter(store, new FakeScreenshots({ 'orders-page': pair }), API, () => NOW, random);
        const images = await minter.imagesFor({ organizationId: ORG_A, runId: RUN, requestedAt: REQUESTED, probeIds: ['orders-page'] });

        expect(random).toHaveBeenCalledTimes(2);
        expect(random).toHaveBeenCalledWith(32);
        const base = tokenOf(images['orders-page'].base);
        const pr = tokenOf(images['orders-page'].pr);
        expect(images['orders-page'].base).toBe(`${API}/runtime/public/evidence/${base}`);
        expect(base).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(pr).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(base).not.toBe(pr);

        const rows = [...store.rows.values()];
        expect(rows.map((r) => r.evidenceKey).sort()).toEqual([`${ORG_A}/${RUN}/base/${BASE_STEP}/screenshot-1`, `${ORG_A}/${RUN}/pr/${PR_STEP}/screenshot-1`]);
        expect(store.rows.get(evidenceImageTokenHash(base))?.evidenceKey).toBe(`${ORG_A}/${RUN}/base/${BASE_STEP}/screenshot-1`);
        // The token itself is never stored.
        expect(JSON.stringify(rows)).not.toContain(base);
        expect(JSON.stringify(rows)).not.toContain(pr);
        for (const r of rows) {
            expect(r.contentType).toBe('image/png');
            expect(r.organizationId).toBe(ORG_A);
            expect(r.expiresAt).toBe('2027-01-07T11:50:00.000Z');
        }
    });

    it('two mints never share a token (not derived from ids)', async () => {
        const store = new InMemoryEvidenceImageLinkStore();
        const minter = new EvidenceImageMinter(store, new FakeScreenshots({ 'orders-page': pair }), API, () => NOW);
        const a = await minter.imagesFor({ organizationId: ORG_A, runId: RUN, requestedAt: REQUESTED, probeIds: ['orders-page'] });
        const b = await minter.imagesFor({ organizationId: ORG_A, runId: RUN, requestedAt: REQUESTED, probeIds: ['orders-page'] });
        expect(a['orders-page'].pr).not.toBe(b['orders-page'].pr);
        expect(store.rows.size).toBe(4);
        expect(mintEvidenceImageToken()).not.toBe(mintEvidenceImageToken());
    });

    it('reads the screenshots for the org and Run it was given, and only for the probes the comment shows', async () => {
        const screenshots = new FakeScreenshots({ 'orders-page': pair, other: pair });
        const minter = new EvidenceImageMinter(new InMemoryEvidenceImageLinkStore(), screenshots, API, () => NOW);
        const images = await minter.imagesFor({ organizationId: ORG_A, runId: RUN, requestedAt: REQUESTED, probeIds: ['orders-page'] });
        expect(screenshots.calls).toEqual([{ scope: { organizationId: ORG_A, runId: RUN }, probeIds: ['orders-page'] }]);
        expect(Object.keys(images)).toEqual(['orders-page']);
    });

    it('mints nothing for a type that is not a screenshot', async () => {
        const store = new InMemoryEvidenceImageLinkStore();
        const bad: ScreenshotPair = { base: { stepId: BASE_STEP, type: 'har' as any }, pr: { stepId: PR_STEP, type: 'logs' as any } };
        const minter = new EvidenceImageMinter(store, new FakeScreenshots({ 'orders-page': bad }), API, () => NOW);
        expect(await minter.imagesFor({ organizationId: ORG_A, runId: RUN, requestedAt: REQUESTED, probeIds: ['orders-page'] })).toEqual({});
        expect(store.rows.size).toBe(0);
    });

    it('mints only the side whose step id is a valid key, and does not hide an error that is not an invalid key', async () => {
        const store = new InMemoryEvidenceImageLinkStore();
        const half: ScreenshotPair = { base: { stepId: '../../org-b', type: 'screenshot-1' }, pr: { stepId: PR_STEP, type: 'screenshot-1' } };
        const minter = new EvidenceImageMinter(store, new FakeScreenshots({ 'orders-page': half }), API, () => NOW);
        const images = await minter.imagesFor({ organizationId: ORG_A, runId: RUN, requestedAt: REQUESTED, probeIds: ['orders-page'] });
        expect(Object.keys(images['orders-page'])).toEqual(['pr']);
        expect(store.rows.size).toBe(1);

        const broken = { toString: () => { throw new TypeError('not a string'); } } as unknown as string;
        const bug: ScreenshotPair = { base: { stepId: broken, type: 'screenshot-1' } };
        const failing = new EvidenceImageMinter(new InMemoryEvidenceImageLinkStore(), new FakeScreenshots({ 'orders-page': bug }), API, () => NOW);
        await expect(failing.imagesFor({ organizationId: ORG_A, runId: RUN, requestedAt: REQUESTED, probeIds: ['orders-page'] })).rejects.toThrow(TypeError);
    });

    it('mints nothing without the API public URL, without probes, or past the evidence retention', async () => {
        const store = new InMemoryEvidenceImageLinkStore();
        const screenshots = new FakeScreenshots({ 'orders-page': pair });
        expect(await new EvidenceImageMinter(store, screenshots, '', () => NOW).imagesFor({ organizationId: ORG_A, runId: RUN, requestedAt: REQUESTED, probeIds: ['orders-page'] })).toEqual({});
        expect(await new EvidenceImageMinter(store, screenshots, API, () => NOW).imagesFor({ organizationId: ORG_A, runId: RUN, requestedAt: REQUESTED, probeIds: [] })).toEqual({});
        expect(
            await new EvidenceImageMinter(store, screenshots, API, () => NOW).imagesFor({ organizationId: ORG_A, runId: RUN, requestedAt: '2026-10-01T00:00:00.000Z', probeIds: ['orders-page'] }),
        ).toEqual({});
        expect(store.rows.size).toBe(0);
        expect(screenshots.calls).toHaveLength(0);
    });
});
