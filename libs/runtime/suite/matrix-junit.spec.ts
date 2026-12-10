import { matrixJUnit, scenarioIds } from '../../../tests/e2e/lib/matrix-junit';
import { parseJUnit } from './junit';

it('maps scenario files and parses failures and skips by spec', () => {
    expect(
        scenarioIds(['tests/e2e/scenarios/kody-rules.ts,checkout login']),
    ).toEqual(['kody-rules-create-and-apply', 'checkout', 'login']);
    const base = {
        scenarioId: 'checkout',
        cell: { target: 'cloud', provider: 'github', license: 'free' },
        durationMs: 150,
        evidence: {},
        startedAt: '',
        finishedAt: '',
    } as const;
    const xml = matrixJUnit([
        { ...base, status: 'failed', errorMessage: 'denied <x> & "y"' },
        { ...base, status: 'skipped' },
    ]);
    expect(parseJUnit(xml)[0]).toMatchObject({
        spec: 'tests/e2e/scenarios/checkout.ts',
        tests: [
            { status: 'failed', attempts: [{ error: 'denied <x> & "y"' }] },
            { status: 'skipped' },
        ],
    });
});
