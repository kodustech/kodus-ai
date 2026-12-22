import { LicensedRuntimeRelease } from './licensed-runtime-release.gate';

const ORG = 'org-1';

const make = (track: boolean, entitled: boolean) => {
    const releaseTrack = { isEnabledFor: jest.fn(async () => track) };
    const entitlement = { isEntitled: jest.fn(async () => entitled) };
    return { gate: new LicensedRuntimeRelease(releaseTrack, entitlement), releaseTrack, entitlement };
};

describe('LicensedRuntimeRelease', () => {
    it('opens the Runtime to an organization on its release track that holds the license', async () => {
        const { gate } = make(true, true);
        await expect(gate.isEnabledFor(ORG)).resolves.toBe(true);
    });

    it('a license alone does not open it before the release, nor the release without a license', async () => {
        await expect(make(false, true).gate.isEnabledFor(ORG)).resolves.toBe(false);
        await expect(make(true, false).gate.isEnabledFor(ORG)).resolves.toBe(false);
    });

    it('does not ask the license for an organization the Runtime is not released to', async () => {
        const { gate, entitlement } = make(false, true);
        await gate.isEnabledFor(ORG);
        expect(entitlement.isEntitled).not.toHaveBeenCalled();
    });

    it('no organization is a no, asked of neither', async () => {
        const { gate, releaseTrack, entitlement } = make(true, true);
        await expect(gate.isEnabledFor(undefined)).resolves.toBe(false);
        expect(releaseTrack.isEnabledFor).not.toHaveBeenCalled();
        expect(entitlement.isEntitled).not.toHaveBeenCalled();
    });

    it('a check that throws is a no', async () => {
        const releaseTrack = { isEnabledFor: jest.fn(async () => true) };
        const entitlement = { isEntitled: jest.fn(async () => { throw new Error('boom'); }) };
        await expect(new LicensedRuntimeRelease(releaseTrack, entitlement).isEnabledFor(ORG)).resolves.toBe(false);
    });
});
