import { readFileSync } from 'fs';
import { join } from 'path';

// Production must not run with degrade unconfigured: both control-plane processes wire it where
// they build RuntimeMetrics, and both main.ts files assert it before they serve.

const src = (rel: string) => readFileSync(join(__dirname, '../..', rel), 'utf8');

describe('degrade wiring', () => {
    it.each([
        ['hub module', 'hub/runtime-hub.module.ts'],
        ['worker module', 'worker/runtime-worker.module.ts'],
    ])('the %s calls configureDegrade', (_name, file) => {
        expect(src(file)).toMatch(/configureDegrade\(\{ log: [^}]*metrics[^}]*\}\)/);
    });

    it.each([
        ['hub', 'hub/main.ts'],
        ['worker', 'worker/main.ts'],
    ])('the %s bootstrap fails at startup when degrade was not configured', (_name, file) => {
        const text = src(file);
        expect(text).toContain('assertDegradeConfigured()');
        expect(text.indexOf('assertDegradeConfigured()')).toBeGreaterThan(text.indexOf('createRuntimeHubApp') >= 0 ? text.indexOf('createRuntimeHubApp') : text.indexOf('NestFactory.createApplicationContext'));
    });

    it('the worker asserts before app.init() starts consuming workflows', () => {
        const text = src('worker/main.ts');
        expect(text.indexOf('assertDegradeConfigured()')).toBeLessThan(text.indexOf('await app.init()'));
    });
});
