import { FakeHostProvider } from '@libs/runtime/fleet/testing';
import type { HostProvider } from '@libs/runtime/fleet/host-provider';

import { collectHostLogs, HOST_LOGS_SECTION_BYTES, scrubLogs, tailBytes } from './host-logs';

describe('host logs bound and redaction', () => {
    it('keeps the last bytes from a line start, and says it cut', () => {
        const text = Array.from({ length: 100 }, (_, i) => `line-${i}`).join('\n');
        const r = tailBytes(text, 50);
        expect(r.cut).toBe(true);
        expect(r.text.length).toBeLessThanOrEqual(50);
        expect(r.text.endsWith('line-99')).toBe(true);
        expect(r.text.startsWith('line-')).toBe(true);
        expect(tailBytes('short', 50)).toEqual({ text: 'short', cut: false });
    });

    it('replaces secret-shaped parts whole, in a line longer than a log field would allow', () => {
        const long = `${'x'.repeat(2_000)} kodus_${'Z9y8X7w6V5u4T3s2R1q0P9o8'} Bearer abcdefghij1234567890 ${'y'.repeat(2_000)}`;
        const out = scrubLogs(long);
        expect(out).not.toContain('Z9y8X7w6V5u4T3s2R1q0P9o8');
        expect(out).not.toContain('abcdefghij1234567890');
        expect(out.length).toBeGreaterThan(4_000);
    });

    it('cuts each section to its size cap', async () => {
        const p = new FakeHostProvider({ startState: 'running' });
        const h = await p.create({ hostId: 'h', clientToken: 't', cls: { kind: 'HostClass', name: 'f', provider: 'fake' } as never, bootstrap: { hubUrl: 'u', hubCa: 'c', token: 't' }, tags: { installation: 'it-installation', pool: 'p', host: 'h' } });
        p.execOutputs.set('journalctl', `${'a-line-of-the-journal\n'.repeat(40_000)}last-line`);
        const logs = await collectHostLogs(p, h.providerId);
        expect(Buffer.byteLength(logs.journal)).toBeLessThanOrEqual(HOST_LOGS_SECTION_BYTES);
        expect(logs.journal.endsWith('last-line')).toBe(true);
        expect(logs.truncated).toBe(true);
        expect(logs.error).toBeNull();
    });

    it('gives up at the deadline when the machine never answers, and never throws', async () => {
        const hang = { kind: 'fake', exec: () => new Promise(() => undefined) } as unknown as HostProvider;
        const t0 = Date.now();
        expect(await collectHostLogs(hang, 'x', 50)).toEqual({ journal: '', dmesg: '', truncated: false, error: 'capture_timed_out' });
        expect(Date.now() - t0).toBeLessThan(2_000);
    });

    it('names a command that failed or timed out on the machine', async () => {
        const p = { kind: 'fake', exec: async (_i: string, c: string) => (c.includes('journalctl') ? { exitCode: 1, stdout: '', stderr: 'x', timedOut: false } : { exitCode: null, stdout: 'partial', stderr: '', timedOut: true }) } as unknown as HostProvider;
        expect(await collectHostLogs(p, 'x')).toMatchObject({ dmesg: 'partial', error: 'journal:exit_1,dmesg:timed_out' });
    });
});
