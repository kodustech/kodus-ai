import { discoverFlowsFromTree } from './flow-discovery';

it('groups fallback specs, skipping generated files and the scenario registry', () => {
    const path = 'tests/e2e/scenarios/checkout.ts';
    expect(
        discoverFlowsFromTree([
            path,
            'tests/e2e/scenarios/index.ts',
            'dist/test_cart.py',
        ]),
    ).toEqual({
        specs: [path],
        flows: [{ name: 'Scenarios', specs: [path] }],
    });
    expect(
        discoverFlowsFromTree(['web/cart/a.custom', 'web/cart/test_b.py'], {
            cwd: 'web',
            specs: '**/*.custom',
        }).specs,
    ).toEqual(['cart/a.custom']);
});
