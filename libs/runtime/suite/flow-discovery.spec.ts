import { discoverFlowsFromTree } from './flow-discovery';

it('groups fallback specs, skipping generated files and the scenario registry', () => {
    const path = 'tests/e2e/scenarios/checkout.ts';
    expect(
        discoverFlowsFromTree([
            path,
            'tests/e2e/scenarios/index.ts',
            'libs/core/foo.spec.ts',
            'cypress/e2e/checkout/cart.cy.ts',
            'spec/system/billing_spec.rb',
            'dist/test_cart.py',
        ]),
    ).toEqual({
        specs: [
            'cypress/e2e/checkout/cart.cy.ts',
            'spec/system/billing_spec.rb',
            path,
        ],
        flows: [
            { name: 'Checkout', specs: ['cypress/e2e/checkout/cart.cy.ts'] },
            { name: 'System', specs: ['spec/system/billing_spec.rb'] },
            { name: 'Scenarios', specs: [path] },
        ],
    });
    expect(
        discoverFlowsFromTree(['web/cart/a.custom', 'web/cart/test_b.py'], {
            cwd: 'web',
            specs: '**/*.custom',
        }).specs,
    ).toEqual(['cart/a.custom']);
});
