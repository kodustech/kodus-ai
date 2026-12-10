import { readFileSync } from 'fs';
import { join } from 'path';

// The critical-path files converted by the degrade change keep no unconverted silent catch: what is left in the
// baseline for them is justified, with its creation site named (docs/runtime/degrade.md).
const ROOT = join(__dirname, '../../../../..');

describe('the converted critical-path files', () => {
    it('has no baseline-status site left in the five converted critical-path files', () => {
        const b = JSON.parse(readFileSync(join(ROOT, 'scripts/runtime/silent-catch-baseline.json'), 'utf8')) as { entries: Array<{ fingerprint: string; status: string; reason: string }> };
        const files = ['run-orchestrator.ts', 'claim.service.ts', 'image-store.service.ts', 'suite-engine.ts', 'hub-environment-runtime.ts'];
        const left = b.entries.filter((e) => files.some((f) => e.fingerprint.startsWith(`apps/runtime/src/`) && e.fingerprint.split(' | ')[0].endsWith(`/${f}`)));
        expect(left.filter((e) => e.status === 'baseline')).toEqual([]);
        for (const e of left) expect(e.reason).toMatch(/creation site/);
    });
});
