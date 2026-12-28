import { isPlatformNotRunCause, NOT_RUN_CAUSE_PHRASE, notRunCauseOf } from './not-run-cause';

describe('the cause code of a hub refusal', () => {
    it('reads the hub reasons that are codes', () => {
        for (const c of ['builder_ended', 'wait_timeout', 'no_pr_image', 'nothing_built', 'secret_in_image', 'cell_closing']) expect(notRunCauseOf(`PR image unavailable: ${c}`)).toBe(c);
        expect(notRunCauseOf(undefined)).toBeUndefined();
    });

    it('tells a push the infrastructure lost from one the PR may have caused', () => {
        for (const k of ['token_expired', 'canceled', 'timeout', 'network', 'registry_503', 'registry_429']) expect(notRunCauseOf(`PR image unavailable: push_failed: ${k}: boom`)).toBe('push_infra');
        for (const k of ['registry_403', 'blob_verify', 'digest_mismatch', 'other', 'unscanned_layer']) expect(notRunCauseOf(`PR image unavailable: push_failed: ${k}: boom`)).toBe('push_failed');
        expect(notRunCauseOf('PR image unavailable: something the cell invented')).toBe('unknown');
    });

    it('only the platform causes are the platform\'s', () => {
        expect(['builder_ended', 'wait_timeout', 'push_infra'].every((c) => isPlatformNotRunCause(c as never))).toBe(true);
        expect(isPlatformNotRunCause('cell_closing')).toBe(false);
        expect(['no_pr_image', 'nothing_built', 'secret_in_image', 'push_failed', 'unknown', undefined].some((c) => isPlatformNotRunCause(c as never))).toBe(false);
    });
});

describe('spec_timeout', () => {
    // A spec stopped at its cap is not the platform's fault (it may be the PR's own hang) and has a phrase of its own for the check.
    it('is a code with a fixed phrase and never a platform cause', () => {
        expect(notRunCauseOf('spec_timeout')).toBe('spec_timeout');
        expect(isPlatformNotRunCause('spec_timeout')).toBe(false);
        expect(NOT_RUN_CAUSE_PHRASE.spec_timeout).toBe('a spec ran past its time cap and was stopped');
    });
});
