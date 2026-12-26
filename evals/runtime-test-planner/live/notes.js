// The planner notes a case runs with (.kodus/runtime-notes.md of the base).
//
// The base's notes say how to sign in (sign up in given requests) and which
// capture path reads the token (`$.data.accessToken`, not `$.json...`): the
// strategy the login cases test and the fix of the capture-path change. A
// case that measures either runs on a variant without it, committed on top
// of the base as the eval's own base. `full` keeps the notes as they are,
// which is what a Run reads once the notes ship.
//
// - full:       unchanged.
// - no-capture: the sign-in steps stay, without the capture paths and the
//               hint that `$.json...` finds nothing.
// - none:       no "Signing in" section.
const NOTES_PATH = '.kodus/runtime-notes.md';
const VARIANTS = ['full', 'no-capture', 'none'];

function replaceOnce(text, from, to, what) {
    const at = typeof from === 'string' ? text.indexOf(from) : text.search(from);
    if (at < 0) throw new Error(`notes: ${what} not found; the base's notes changed, update live/notes.js`);
    return text.replace(from, to);
}

/** The notes text of `variant`; throws when the base's notes no longer have what the variant removes. */
function notesVariant(text, variant) {
    if (variant === 'full') return text;
    if (variant === 'none') {
        return replaceOnce(text, /## Signing in\n[\s\S]*?(?=\n## )/, '', 'the "Signing in" section').replace(/\n{3,}/g, '\n\n');
    }
    if (variant === 'no-capture') {
        let out = replaceOnce(
            text,
            /(`POST \/auth\/login` with `\{"email","password"\}` of that account); capture `"token":"\$\.data\.accessToken"` \(the path starts at the answer's JSON body: `\$\.json\.\.\.` finds nothing\)\./,
            '$1.',
            'the token capture of step 2',
        );
        out = replaceOnce(out, /(`GET \/team` with `Authorization: Bearer )\{\{token\}\}(`); capture `"teamId":"\$\.data\[0\]\.uuid"`\./, '$1<token>$2.', 'the team capture of step 3');
        out = replaceOnce(out, /sends `Authorization: Bearer \{\{token\}\}`/, 'sends `Authorization: Bearer <token>`', 'the bearer of step 4');
        if (/\$\.data|\$\.json|\{\{token\}\}/.test(out)) throw new Error('notes: a capture path is left in the no-capture variant');
        return out;
    }
    throw new Error(`notes: unknown variant ${variant} (${VARIANTS.join(', ')})`);
}

module.exports = { notesVariant, NOTES_PATH, VARIANTS };
