import { readFileSync } from 'fs';
import { join } from 'path';

// Production must not run with degrade unconfigured: every control-plane process (hub, worker, fleet) wires it
// where it builds RuntimeMetrics, and its main.ts asserts it before it serves.

const src = (rel: string) => readFileSync(join(__dirname, '../..', rel), 'utf8');

describe('degrade wiring', () => {
    it.each([
        ['hub module', 'hub/runtime-hub.module.ts'],
        ['worker module', 'worker/runtime-worker.module.ts'],
        ['fleet module', 'fleet/runtime-fleet.module.ts'],
    ])('the %s calls configureDegrade', (_name, file) => {
        expect(src(file)).toMatch(/configureDegrade\(\{ log: [^}]*metrics[^}]*\}\)/);
    });

    it.each([
        ['hub', 'hub/main.ts'],
        ['worker', 'worker/main.ts'],
        ['fleet', 'fleet/main.ts'],
    ])('the %s bootstrap fails at startup when degrade was not configured', (_name, file) => {
        const text = src(file);
        expect(text).toContain('assertDegradeConfigured()');
        expect(text.indexOf('assertDegradeConfigured()')).toBeGreaterThan(text.indexOf('createRuntimeHubApp') >= 0 ? text.indexOf('createRuntimeHubApp') : text.indexOf('NestFactory.createApplicationContext'));
    });

    it.each([
        ['worker', 'worker/main.ts'],
        ['fleet', 'fleet/main.ts'],
    ])('the %s asserts before app.init() starts its loops', (_name, file) => {
        const text = src(file);
        expect(text.indexOf('assertDegradeConfigured()')).toBeLessThan(text.indexOf('await app.init()'));
    });
});
