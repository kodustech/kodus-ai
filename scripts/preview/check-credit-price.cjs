// Run inside the billing environment. Only read the configured Price.
const assert = require('node:assert/strict');
async function check(env, expectedBrlCents, get = fetch) {
    const id = env.STRIPE_CREDITS_PRICE_ID;
    assert.equal(Number(env.CREDITS_MARKUP_PCT), 10);
    assert.ok(/^price_[A-Za-z0-9]+$/.test(id) && env.STRIPE_SECRET_KEY);
    assert.ok(Number.isSafeInteger(expectedBrlCents) && expectedBrlCents > 0);
    const response = await get(
        'https://api.stripe.com/v1/prices/' +
            id +
            '?expand%5B%5D=currency_options',
        {
            redirect: 'error',
            headers: { Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY },
            signal: AbortSignal.timeout(10000),
        },
    );
    assert.ok(response.ok);
    const price = await response.json();
    assert.ok(
        price.id === id &&
            price.active &&
            price.type === 'one_time' &&
            price.billing_scheme === 'per_unit' &&
            !price.transform_quantity,
    );
    assert.equal(price.currency, 'usd');
    assert.equal(price.unit_amount, 110);
    assert.equal(price.currency_options?.brl?.unit_amount, expectedBrlCents);
    return price.livemode ? 'live' : 'test';
}
module.exports = { check };
if (require.main === module)
    check(process.env, Number(process.argv[2]))
        .then((mode) => console.log('Verified 10% credit price in', mode))
        .catch(() => {
            console.error(
                'Credit price not verified. Check markup, Price ID, USD, approved BRL cents and API access.',
            );
            process.exitCode = 1;
        });
