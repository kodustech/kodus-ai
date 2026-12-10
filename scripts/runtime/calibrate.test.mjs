import assert from 'node:assert/strict';
import { test } from 'node:test';

import { failingRoutes, isFinal, judge } from './calibrate.mjs';

const comment = [
    '### 🔴 Kody Proof · 2 regressions',
    '',
    '**Findings**',
    '',
    '- ❌ **Regression: Quantity validation now runs before the cart lookup**',
    '  `POST /carts/:id/items` · `bad-quantity`: 404 on main, 400 on this PR.',
    '- ❌ **Regression** `GET /orders/:id`: 404 on main, 200 on this PR.',
    '- ❌ **Error on a new endpoint** `POST /coupons`: 500 on this PR; main has no such route (404).',
    '- 🟡 **Intended change** `POST /carts`: 201 on main, 201 on this PR.',
].join('\n');

test('reads every failing route, titled or not, and nothing else', () => {
    assert.deepEqual(failingRoutes(comment), ['POST /carts/:id/items', 'GET /orders/:id', 'POST /coupons']);
});

test('a missed bug and a false regression both fail the case', () => {
    const r = judge({ regressions: ['POST /carts/:id/items', 'GET /orders/:id', 'DELETE /carts/:id'] }, comment);
    assert.equal(r.pass, false);
    assert.deepEqual(r.missed, ['DELETE /carts/:id']);
    assert.deepEqual(r.falsePositives, ['POST /coupons']);
    assert.equal(judge({ regressions: ['POST /carts/:id/items', 'GET /orders/:id', 'POST /coupons'] }, comment).pass, true);
});

test('a running or queued comment is not the final report', () => {
    assert.equal(isFinal('### ⏳ Kody Proof · running\n'), false);
    assert.equal(isFinal('### ⏳ Kody Proof · queued\n'), false);
    assert.equal(isFinal(comment), true);
});
