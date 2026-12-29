# Calibration: PRs with known outcomes

**Status:** in use on the dev stack (2026-12-08). Script `scripts/runtime/calibrate.mjs`, cases in `scripts/runtime/calibration/`.

A change to the planner, the gate or the publisher can make the Runtime miss a bug or call a described change a
regression, and a unit test of one rule does not show either. Calibration runs a fixed set of PRs whose outcome is
known through the product (the `@kody proof` comment trigger) and compares the comment's findings with it. The idea
comes from oracle testing: a checker is trusted only once it rejects a named wrong answer, so every planted bug is a
wrong answer the Runtime must reject, and every described change is a right answer it must accept.

## What a case says

Each case names a PR and the routes the comment must report as failing (`expect.regressions`: a "❌ Regression" or
"❌ Error on a new endpoint" bullet, by its route). The case fails on a **missed regression** (a planted bug the
comment does not report) and on a **false regression** (a failing route the case does not expect). Several findings
on one route count once.

## Running it

```bash
node scripts/runtime/calibrate.mjs --repo <owner/name> scripts/runtime/calibration/shop-cases.json
```

It comments `@kody proof` on each case's PR, waits for each final comment of a Run requested after that (one hour at
most per PR; the dev fleet runs one Run at a time), prints PASS or FAIL per case with what was missed or added, and
exits 1 when any case fails. `--no-trigger` judges the comments already on the PRs. The parser has its own tests:
`node --test scripts/runtime/calibrate.test.mjs`.

## The shop cases

`shop-cases.json` is the shop test app (Express, Postgres, a static orders page):

| PR | Kind | Must report |
|---|---|---|
| #50 | feature, every change described (coupons, a 409 stock limit, order status) | nothing |
| #51 | refactor, "no behavior change intended", two planted bugs and one real | `POST /carts/:id/items`, `DELETE /carts/:id/items/:productId`, `GET /orders/:id` |
| #52 | orders page, list visibility inverted | `GET /` |

Baseline on 2026-12-08: 2/3. #50 still reports the described 409 as a regression: the intent author drops the
sentence because its request needs a cart created first.

## Adding a case

Add a PR to the test app whose outcome you know before the Run, then a case with the routes it must report. Plant a
bug of a class the Runtime missed once, so the class stays covered; keep a described change that was once a false
regression, so it stays accepted.
