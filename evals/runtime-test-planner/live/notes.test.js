// Offline: the notes variants of live/notes.js on a copy of the base's notes.
//   node --test evals/runtime-test-planner/live/notes.test.js
const test = require('node:test');
const assert = require('node:assert');
const { notesVariant } = require('./notes');

const NOTES = `# Kody Runtime environment

## Services

- \`kodus-api\` port 3001.

## Signing in

- API probes make their own account in their given requests:
  1. \`POST /auth/signUp\` with \`{"name","email","password"}\`.
  2. \`POST /auth/login\` with \`{"email","password"}\` of that account; capture \`"token":"$.data.accessToken"\` (the path starts at the answer's JSON body: \`$.json...\` finds nothing).
  3. \`GET /team\` with \`Authorization: Bearer {{token}}\`; capture \`"teamId":"$.data[0].uuid"\`. The organization id is in the token's claims.
  4. The probe sends \`Authorization: Bearer {{token}}\` and \`teamId\` where the route reads it.

## What fails closed

- LLM calls.
`;

test('full keeps the notes; none drops the sign-in section and nothing else', () => {
    assert.strictEqual(notesVariant(NOTES, 'full'), NOTES);
    const none = notesVariant(NOTES, 'none');
    assert.ok(!/Signing in|signUp|accessToken/.test(none));
    assert.ok(none.includes('## Services') && none.includes('## What fails closed\n\n- LLM calls.'));
});

test('no-capture keeps the steps and drops every capture path and the $.json hint', () => {
    const out = notesVariant(NOTES, 'no-capture');
    assert.ok(out.includes('2. `POST /auth/login` with `{"email","password"}` of that account.\n'));
    assert.ok(out.includes('3. `GET /team` with `Authorization: Bearer <token>`. The organization id'));
    assert.ok(!/\$\.data|\$\.json|\{\{token\}\}/.test(out));
});

test('a base whose notes changed fails the variant instead of running with the giveaway', () => {
    assert.throws(() => notesVariant(NOTES.replace('## Signing in', '## Accounts'), 'none'), /not found/);
    assert.throws(() => notesVariant(NOTES.replace('$.data.accessToken', '$.data.token'), 'no-capture'), /not found/);
});
