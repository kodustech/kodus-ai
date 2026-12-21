import {
    isSecurityScanParent,
    isSecurityScanSliceProcess,
    SECURITY_SCAN_CLAIM_TIMEOUT_MINUTES,
    SECURITY_SCAN_SLICE_HOST_ENV,
} from './security-scan-runtime';

describe('security-scan runtime', () => {
    it('treats the slice host flag as the child process', () => {
        expect(
            isSecurityScanSliceProcess({ [SECURITY_SCAN_SLICE_HOST_ENV]: '1' }),
        ).toBe(true);
        expect(isSecurityScanSliceProcess({})).toBe(false);
        expect(
            isSecurityScanSliceProcess({ [SECURITY_SCAN_SLICE_HOST_ENV]: '' }),
        ).toBe(false);
    });

    it('tells the deep scan parent from its slice host and other roles', () => {
        expect(isSecurityScanParent({ WORKER_ROLE: 'security-scan' })).toBe(
            true,
        );
        expect(isSecurityScanParent({ WORKER_ROLE: 'SECURITY-SCAN' })).toBe(
            true,
        );
        expect(
            isSecurityScanParent({
                WORKER_ROLE: 'security-scan',
                [SECURITY_SCAN_SLICE_HOST_ENV]: '1',
            }),
        ).toBe(false);
        expect(isSecurityScanParent({ WORKER_ROLE: 'code-review' })).toBe(
            false,
        );
        expect(isSecurityScanParent({})).toBe(false);
    });

    it('steals a silent claim in minutes, not a slice lifetime', () => {
        expect(SECURITY_SCAN_CLAIM_TIMEOUT_MINUTES).toBe(3);
        expect(SECURITY_SCAN_CLAIM_TIMEOUT_MINUTES).toBeLessThan(20);
    });
});
