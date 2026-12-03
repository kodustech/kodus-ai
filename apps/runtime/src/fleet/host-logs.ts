import type { HostProvider } from '@libs/runtime/fleet/host-provider';
import { isProviderError } from '@libs/runtime/fleet/provider-error';
import { redactPatterns } from '@libs/runtime/redaction/redaction';
import { TELEMETRY_SECRET_SHAPES } from '@libs/runtime/telemetry/telemetry-guard';

// What a boat host's cell logged, kept past the host (docs/runtime/host-providers.md §7.0): the cell logs to the `kodus-cell`
// journal on the host, and a destroyed host takes it along. Before a host on which something went wrong is destroyed, the
// fleet reads the journal tail and the kernel log (OOM kills) once, redacted and bounded, and stores them keyed by host.

/** The whole capture, both reads: a destroy is never delayed longer than this. */
export const HOST_LOGS_TIMEOUT_MS = 30_000;
/** Per section; the journal and dmesg together stay within 512 KiB. */
export const HOST_LOGS_SECTION_BYTES = 256 * 1024;
export const JOURNAL_COMMAND = 'sudo journalctl -u kodus-cell --no-pager -o cat -n 2000';
export const DMESG_COMMAND = 'sudo dmesg -T | tail -200';

export interface HostLogs {
    journal: string;
    dmesg: string;
    /** A section was cut to its last bytes. */
    truncated: boolean;
    /** Why a section is missing (a provider error code or timeout), without any provider message. */
    error: string | null;
}

/** The last `max` bytes of the text, from a line start, and whether it was cut. */
export function tailBytes(text: string, max: number): { text: string; cut: boolean } {
    const buf = Buffer.from(text, 'utf8');
    if (buf.length <= max) return { text, cut: false };
    let out = buf.subarray(buf.length - max).toString('utf8');
    // The first line is partial (and may start in the middle of a character): drop it.
    const nl = out.indexOf('\n');
    out = nl >= 0 ? out.slice(nl + 1) : out;
    return { text: out.replace(/^�+/, ''), cut: true };
}

/** Secret-shaped parts replaced, over the whole text so a line is never cut short (same rules as logs and evidence). */
export function scrubLogs(text: string): string {
    let out = text;
    for (const s of TELEMETRY_SECRET_SHAPES) {
        s.pattern.lastIndex = 0;
        out = out.replace(s.pattern, `[redacted:${s.id}]`);
    }
    return redactPatterns(out, undefined, { keepLines: true }).text;
}

function section(text: string): { text: string; cut: boolean } {
    const first = tailBytes(text, HOST_LOGS_SECTION_BYTES);
    // A marker can be longer than the secret it replaced.
    const second = tailBytes(scrubLogs(first.text), HOST_LOGS_SECTION_BYTES);
    return { text: second.text, cut: first.cut || second.cut };
}

/** Reads the journal tail and dmesg from the host. Never throws; what could not be read is named in `error`. */
export async function collectHostLogs(provider: HostProvider, providerId: string, timeoutMs = HOST_LOGS_TIMEOUT_MS): Promise<HostLogs> {
    const exec = provider.exec?.bind(provider);
    if (!exec) return { journal: '', dmesg: '', truncated: false, error: 'exec_unsupported' };
    const timeoutSeconds = Math.max(1, Math.floor(timeoutMs / 1000) - 3);
    const errors: string[] = [];
    const read = async (name: string, command: string) => {
        try {
            const r = await exec(providerId, command, { timeoutSeconds });
            if (r.timedOut) errors.push(`${name}:timed_out`);
            else if (r.exitCode !== 0) errors.push(`${name}:exit_${r.exitCode ?? 'null'}`);
            return r.stdout;
        } catch (e) {
            errors.push(`${name}:${isProviderError(e) ? e.code : 'failed'}`);
            return '';
        }
    };
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref?.();
    });
    try {
        const both = await Promise.race([Promise.all([read('journal', JOURNAL_COMMAND), read('dmesg', DMESG_COMMAND)]), deadline]);
        if (!both) return { journal: '', dmesg: '', truncated: false, error: 'capture_timed_out' };
        const j = section(both[0]);
        const d = section(both[1]);
        return { journal: j.text, dmesg: d.text, truncated: j.cut || d.cut, error: errors.length ? errors.join(',') : null };
    } finally {
        if (timer) clearTimeout(timer);
    }
}
