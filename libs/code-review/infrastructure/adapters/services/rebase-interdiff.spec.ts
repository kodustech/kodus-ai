import { FileChange } from '@libs/core/infrastructure/config/types/general/codeReview.type';

import { completePatch, rebaseInterdiff } from './rebase-interdiff';

const file = (
    filename: string,
    patch: string | undefined,
    extra: Partial<FileChange> = {},
): FileChange =>
    ({
        filename,
        status: 'modified',
        additions: 0,
        deletions: 0,
        changes: 0,
        patch,
        ...extra,
    }) as FileChange;

const hunk = (header: string, ...lines: string[]) =>
    [header, ...lines].join('\n');

describe('rebaseInterdiff', () => {
    const hunkA = hunk(
        '@@ -10,4 +10,5 @@ function a()',
        ' const x = 1;',
        '-return x;',
        '+const y = 2;',
        '+return x + y;',
        ' }',
    );
    const hunkB = hunk(
        '@@ -40,3 +41,4 @@ function b()',
        ' const z = 3;',
        '+log(z);',
        ' return z;',
    );

    it('drops every file when the PR diff is the same as before the rebase', () => {
        const previous = [file('src/a.ts', `${hunkA}\n${hunkB}`)];
        const current = [file('src/a.ts', `${hunkA}\n${hunkB}`)];

        const result = rebaseInterdiff(current, previous);

        expect(result.files).toEqual([]);
        expect(result.unchangedFiles).toEqual(['src/a.ts']);
        expect(result.hunksDropped).toBe(2);
        expect(result.hunksKept).toBe(0);
    });

    it('treats a hunk whose line numbers and farther context moved as unchanged', () => {
        const previous = [
            file(
                'src/a.ts',
                hunk(
                    '@@ -10,5 +10,6 @@ function a()',
                    ' const x = 1;',
                    '-return x;',
                    '+const y = 2;',
                    '+return x + y;',
                    ' }',
                    ' const after = 1;',
                ),
            ),
        ];
        const shifted = hunk(
            '@@ -25,5 +25,6 @@ function a()',
            ' const x = 1;',
            '-return x;',
            '+const y = 2;',
            '+return x + y;',
            ' }',
            ' const after = 2; // edited on main',
        );

        const result = rebaseInterdiff([file('src/a.ts', shifted)], previous);

        expect(result.files).toEqual([]);
    });

    // A rewritten reviewed line is a removal too, and reviews its file whole
    // (#2872, see below); a line the rebase added keeps the narrowing.
    it('keeps only the hunk the rebase added to, with its own header', () => {
        const previous = [file('src/a.ts', `${hunkA}\n${hunkB}`)];
        const extendedB = hunk(
            '@@ -40,3 +41,5 @@ function b()',
            ' const z = 3;',
            '+log(z);',
            '+log(z, "resolved");',
            ' return z;',
        );

        const result = rebaseInterdiff(
            [file('src/a.ts', `${hunkA}\n${extendedB}`)],
            previous,
        );

        expect(result.files).toHaveLength(1);
        expect(result.files[0].patch).toBe(
            hunk(
                '@@ -40,3 +41,5 @@ function b()',
                ' const z = 3;',
                ' log(z);',
                '+log(z, "resolved");',
                ' return z;',
            ),
        );
        expect(result.files[0].additions).toBe(1);
        expect(result.files[0].deletions).toBe(0);
        expect(result.files[0].changes).toBe(1);
        expect(result.partialFiles).toEqual(['src/a.ts']);
        expect(result.hunksKept).toBe(1);
        expect(result.hunksDropped).toBe(1);
    });

    it('shows lines already reviewed as context, like a normal push, when new lines join their block', () => {
        const before = hunk(
            '@@ -7,3 +7,9 @@ export function available()',
            ' }',
            '+',
            '+function reserve() {',
            '+    take();',
            '+}',
        );
        const after = hunk(
            '@@ -7,3 +7,13 @@ export function available()',
            ' }',
            '+',
            '+function reserve() {',
            '+    take();',
            '+}',
            '+',
            '+function release() {',
            '+    give();',
            '+}',
        );

        const result = rebaseInterdiff(
            [file('src/inventory.ts', after)],
            [file('src/inventory.ts', before)],
        );

        expect(result.files).toHaveLength(1);
        expect(result.files[0].patch).toBe(
            hunk(
                '@@ -7,5 +7,13 @@ export function available()',
                ' }',
                ' ',
                ' function reserve() {',
                '     take();',
                ' }',
                '+',
                '+function release() {',
                '+    give();',
                '+}',
            ),
        );
        expect(result.files[0].additions).toBe(4);
        expect(result.files[0].deletions).toBe(0);
        expect(result.partialFiles).toEqual(['src/inventory.ts']);
    });

    it('drops a removed line that was already reviewed from a hunk that stays', () => {
        const before = hunk('@@ -1,3 +1,3 @@', ' a', '-old', '+mid', ' c');
        const after = hunk(
            '@@ -1,3 +1,4 @@',
            ' a',
            '-old',
            '+mid',
            '+new',
            ' c',
        );

        const result = rebaseInterdiff(
            [file('src/a.ts', after)],
            [file('src/a.ts', before)],
        );

        expect(result.files[0].patch).toBe(
            hunk('@@ -1,3 +1,4 @@', ' a', ' mid', '+new', ' c'),
        );
        expect(result.files[0].deletions).toBe(0);
    });

    it('keeps a whole file too rewritten to compare cheaply, and names it', () => {
        const lines = (prefix: string) =>
            Array.from({ length: 5000 }, (_, i) => `+${prefix}${i}`);
        // Every reviewed line is still there, so nothing went missing; the
        // lines added since are too many to compare within the bound.
        const before = hunk('@@ -0,0 +1,5000 @@', ...lines('old'));
        const after = hunk(
            '@@ -0,0 +1,10000 @@',
            ...lines('old'),
            ...lines('new'),
        );
        const current = file('package-lock.json', after);

        const result = rebaseInterdiff(
            [current],
            [file('package-lock.json', before)],
        );

        expect(result.files).toEqual([current]);
        expect(result.uncomparedFiles).toEqual(['package-lock.json']);
    });

    it('keeps an empty context line at the end of a hunk', () => {
        const after = hunk('@@ -1,2 +1,4 @@', ' a', '+b', '+c', ' ');
        // b was reviewed under the same lines; c is new.

        const result = rebaseInterdiff(
            [file('src/a.ts', `${after}\n`)],
            [file('src/a.ts', hunk('@@ -1,2 +1,3 @@', ' a', '+b', ' '))],
        );

        expect(result.files[0].patch).toBe(
            hunk('@@ -1,3 +1,4 @@', ' a', ' b', '+c', ' '),
        );
    });

    it('keeps a file the PR did not touch before the rebase', () => {
        const added = file('src/new.ts', hunkB, { status: 'added' });

        const result = rebaseInterdiff([added], [file('src/a.ts', hunkA)]);

        expect(result.files).toEqual([added]);
        expect(result.unchangedFiles).toEqual([]);
    });

    it('compares a file renamed by the rebase with its old name', () => {
        const renamed = file('src/b.ts', hunkA, {
            status: 'renamed',
            previous_filename: 'src/a.ts',
        });

        const result = rebaseInterdiff([renamed], [file('src/a.ts', hunkA)]);

        expect(result.files).toEqual([]);
        // The lines are the same; the path is not what the review saw.
        expect(result.renamedFiles).toEqual(['src/b.ts']);
    });

    it('names no rename when the reviewed diff already had it', () => {
        const renamed = () =>
            file('src/b.ts', hunkA, {
                status: 'renamed',
                previous_filename: 'src/a.ts',
            });

        const result = rebaseInterdiff([renamed()], [renamed()]);

        expect(result.renamedFiles).toEqual([]);
    });

    it('names a file the host lists with another status than the reviewed diff', () => {
        const result = rebaseInterdiff(
            [file('src/a.ts', hunkA, { status: 'added' })],
            [file('src/a.ts', hunkA)],
        );

        // The lines are the same; what the host says of the file is not.
        expect(result.unchangedFiles).toEqual(['src/a.ts']);
        expect(result.statusChangedFiles).toEqual(['src/a.ts']);
    });

    it('names a file whose patch was cut, now or in the reviewed diff', () => {
        const whole = hunk('@@ -1,3 +1,3 @@', ' a', '-b', '+B', ' c');
        const cut = hunk('@@ -1,3 +1,3 @@', ' a', '-b', '+B');

        expect(
            rebaseInterdiff([file('src/a.ts', cut)], [file('src/a.ts', whole)])
                .incompleteFiles,
        ).toEqual(['src/a.ts']);
        expect(
            rebaseInterdiff([file('src/a.ts', whole)], [file('src/a.ts', cut)])
                .incompleteFiles,
        ).toEqual(['src/a.ts']);
        expect(
            rebaseInterdiff(
                [file('src/a.ts', whole)],
                [file('src/a.ts', whole)],
            ).incompleteFiles,
        ).toEqual([]);
    });

    it('names no reshaped file when a rebase only moved the line numbers', () => {
        const moved = (patch: string) =>
            patch.replace(/@@ -(\d+)/g, (_m, n) => `@@ -${Number(n) + 7}`);
        const result = rebaseInterdiff(
            [file('src/a.ts', moved(`${hunkA}\n${hunkB}`))],
            [file('src/a.ts', `${hunkA}\n${hunkB}`)],
        );

        expect(result.unchangedFiles).toEqual(['src/a.ts']);
        expect(result.reshapedFiles).toEqual([]);
    });

    it('names a file whose change moved to a spot with the same neighbours', () => {
        // Two identical blocks: the change was in the first, now the second.
        const reviewed = hunk(
            '@@ -1,6 +1,7 @@',
            ' if (a) {',
            '   go();',
            '+  log();',
            ' }',
            ' if (a) {',
            '   go();',
            ' }',
        );
        const now = hunk(
            '@@ -1,6 +1,7 @@',
            ' if (a) {',
            '   go();',
            ' }',
            ' if (a) {',
            '   go();',
            '+  log();',
            ' }',
        );

        const result = rebaseInterdiff(
            [file('src/a.ts', now)],
            [file('src/a.ts', reviewed)],
        );

        expect(result.reshapedFiles).toEqual(['src/a.ts']);
    });

    it('names a file whose change has other lines around it', () => {
        const result = rebaseInterdiff(
            [file('src/a.ts', hunkA.replace(' const x = 1;', ' const x = 2;'))],
            [file('src/a.ts', hunkA)],
        );

        expect(result.reshapedFiles).toEqual(['src/a.ts']);
    });

    it('names no status change when the host lists the file as before', () => {
        const result = rebaseInterdiff(
            [file('src/a.ts', hunkA)],
            [file('src/a.ts', hunkA)],
        );

        expect(result.statusChangedFiles).toEqual([]);
    });

    it('treats two hunks that merged into one as unchanged when each change was there before', () => {
        const previous = [
            file(
                'src/a.ts',
                `${hunk('@@ -1,3 +1,3 @@', ' a', '-b', '+B', ' c')}\n${hunk('@@ -9,3 +9,3 @@', ' g', '-h', '+H', ' i')}`,
            ),
        ];
        const merged = hunk(
            '@@ -1,7 +1,7 @@',
            ' a',
            '-b',
            '+B',
            ' c',
            ' g',
            '-h',
            '+H',
            ' i',
        );

        const result = rebaseInterdiff([file('src/a.ts', merged)], previous);

        expect(result.files).toEqual([]);
    });

    it('reviews a change the rebase moved to another place in the file', () => {
        // The same line, now under another function: a normal push would show
        // it removed from one place and added to the other.
        const before = hunk(
            '@@ -1,2 +1,3 @@',
            ' function a() {',
            '+return true;',
        );
        const after = hunk(
            '@@ -9,2 +9,3 @@',
            ' function b() {',
            '+return true;',
        );

        const result = rebaseInterdiff(
            [file('src/a.ts', after)],
            [file('src/a.ts', before)],
        );

        expect(result.files).toHaveLength(1);
        expect(result.files[0].patch).toBe(after);
    });

    it('reviews a change moved to another function under the same blank line', () => {
        // The context line above is blank in both places; the hunk header's
        // section (the enclosing function, on GitHub and GitLab) tells them
        // apart.
        const previous = [
            file(
                'src/auth.ts',
                hunk(
                    '@@ -10,4 +10,5 @@ export function updateProfile(user) {',
                    '   const input = parse(user);',
                    ' ',
                    '+  assertOwner(user);',
                    '   return save(input);',
                ),
            ),
        ];
        const current = [
            file(
                'src/auth.ts',
                hunk(
                    '@@ -40,4 +40,5 @@ export function deleteAccount(user) {',
                    '   const input = parse(user);',
                    ' ',
                    '+  assertOwner(user);',
                    '   return remove(input);',
                ),
            ),
        ];

        expect(rebaseInterdiff(current, previous).unchangedFiles).toEqual([]);
    });

    it('reviews a change moved to another function when only the hunk names the function', () => {
        // No section in the header (Azure, Bitbucket DC): the function line
        // inside the hunk tells the two places apart.
        const before = hunk(
            '@@ -1,4 +1,5 @@',
            ' export function f3(arg) {',
            '     validate(arg);',
            '+    // TODO',
            '     return x;',
        );
        const after = hunk(
            '@@ -9,4 +9,5 @@',
            ' export function f2(arg) {',
            '     validate(arg);',
            '+    // TODO',
            '     return x;',
        );

        const result = rebaseInterdiff(
            [file('src/a.ts', after)],
            [file('src/a.ts', before)],
        );

        expect(result.unchangedFiles).toEqual([]);
    });

    it('reviews a change moved within its function past a line like the one above it', () => {
        const before = hunk(
            '@@ -10,4 +10,4 @@ export function f1(arg) {',
            '     await flush();',
            '-    const input = parse(arg);',
            '+    assertOwner(arg);',
            ' }',
        );
        const after = hunk(
            '@@ -9,5 +9,5 @@ export function f1(arg) {',
            '     await flush();',
            '+    assertOwner(arg);',
            '     return save(input);',
            '     await flush();',
            '-    const input = parse(arg);',
            ' }',
        );

        const result = rebaseInterdiff(
            [file('src/a.ts', after)],
            [file('src/a.ts', before)],
        );

        expect(result.files).toHaveLength(1);
        expect(result.files[0].patch).toContain('+    assertOwner(arg);');
    });

    it('takes the function a change sits in, not the one the hunk header names', () => {
        // Git names a hunk after the last function line before its first
        // line; a function that starts inside the hunk is the one that counts.
        const before = hunk(
            '@@ -4,7 +4,8 @@ export function a() {',
            ' }',
            ' ',
            ' export function b() {',
            '   const y = 1;',
            '+  log(y);',
            '   return y;',
        );
        const after = hunk(
            '@@ -4,7 +4,8 @@ export function a() {',
            ' }',
            ' ',
            ' export function c() {',
            '   const y = 1;',
            '+  log(y);',
            '   return y;',
        );

        const result = rebaseInterdiff(
            [file('src/a.ts', after)],
            [file('src/a.ts', before)],
        );

        expect(result.unchangedFiles).toEqual([]);
    });

    it('reviews a block moved between two methods of one class', () => {
        // Methods are indented, so the enclosing scope is the nearest line
        // above with less indentation, not the class line at column 0.
        const before = hunk(
            '@@ -13,6 +13,6 @@ export class Service {',
            '     m2(arg) {',
            '         ',
            '-        count++;',
            '+        await flush();',
            '     }',
        );
        const after = hunk(
            '@@ -1,6 +1,7 @@ export class Service {',
            '     m0(arg) {',
            '         ',
            '+        await flush();',
            '     }',
        );

        const result = rebaseInterdiff(
            [file('src/a.ts', after)],
            [file('src/a.ts', before)],
        );

        expect(result.unchangedFiles).toEqual([]);
    });

    it('still matches a change in the same method under the same lines', () => {
        const before = hunk(
            '@@ -13,6 +13,6 @@ export class Service {',
            '     m2(arg) {',
            '         ',
            '+        await flush();',
            '     }',
        );
        const after = hunk(
            '@@ -40,6 +40,6 @@ export class Service {',
            '     m2(arg) {',
            '         ',
            '+        await flush();',
            '     }',
        );

        const result = rebaseInterdiff(
            [file('src/a.ts', after)],
            [file('src/a.ts', before)],
        );

        expect(result.unchangedFiles).toEqual(['src/a.ts']);
    });

    it('still matches a change whose hunk header carries no section', () => {
        const before = hunk('@@ -1,2 +1,3 @@', ' a', '+b');
        const after = hunk('@@ -30,2 +30,3 @@', ' a', '+b');

        const result = rebaseInterdiff(
            [file('src/a.ts', after)],
            [file('src/a.ts', before)],
        );

        expect(result.unchangedFiles).toEqual(['src/a.ts']);
    });

    it('reviews a change again when the line right above it changed', () => {
        // The price of telling moved changes apart: the target branch editing
        // the line above a change makes that change read as new.
        const before = hunk('@@ -1,2 +1,3 @@', ' const x = 1;', '+use(x);');
        const after = hunk('@@ -1,2 +1,3 @@', ' const x = 2;', '+use(x);');

        const result = rebaseInterdiff(
            [file('src/a.ts', after)],
            [file('src/a.ts', before)],
        );

        expect(result.files).toHaveLength(1);
    });

    it('keeps the second copy of a change that appeared once before', () => {
        const once = hunk('@@ -1,2 +1,2 @@', ' a', '-b', '+B');
        const twice = hunk('@@ -20,2 +20,2 @@', ' z', '-b', '+B');

        const result = rebaseInterdiff(
            [file('src/a.ts', `${once}\n${twice}`)],
            [file('src/a.ts', once)],
        );

        expect(result.files).toHaveLength(1);
        expect(result.files[0].patch).toBe(twice);
    });

    it('keeps a whole file whose diff either side could not provide', () => {
        const noCurrentPatch = file('src/big.ts', undefined);
        const noPreviousPatch = file('src/c.ts', hunkA);

        const result = rebaseInterdiff(
            [noCurrentPatch, noPreviousPatch],
            [file('src/big.ts', hunkA), file('src/c.ts', undefined)],
        );

        expect(result.files).toEqual([noCurrentPatch, noPreviousPatch]);
    });

    it('ignores what comes before the first hunk and "no newline" markers', () => {
        const withHeader = [
            'diff --git a/src/a.ts b/src/a.ts',
            'index 1111111..2222222 100644',
            '--- a/src/a.ts',
            '+++ b/src/a.ts',
            hunkA,
            '\\ No newline at end of file',
        ].join('\n');

        const result = rebaseInterdiff(
            [file('src/a.ts', hunkA)],
            [file('src/a.ts', withHeader)],
        );

        expect(result.files).toEqual([]);
    });

    it('ignores carriage returns at the end of a line', () => {
        const crlf = hunkA.split('\n').join('\r\n');

        const result = rebaseInterdiff(
            [file('src/a.ts', hunkA)],
            [file('src/a.ts', crlf)],
        );

        expect(result.files).toEqual([]);
    });

    it('reviews whole the file whose push dropped a line the review had added (#2319, #2872)', () => {
        const before = hunk(
            '@@ -1,3 +1,4 @@ function pay()',
            ' const order = find(id);',
            '+if (!order) return;',
            '+log(order.id);',
            ' }',
        );
        const after = hunk(
            '@@ -1,3 +1,4 @@ function pay()',
            ' const order = find(id);',
            '+log(order.id);',
            ' }',
        );

        const result = rebaseInterdiff(
            [file('src/pay.ts', after)],
            [file('src/pay.ts', before)],
        );

        // Narrowed, nothing is left and the run would skip with "No changed
        // files" (#2319). The removal cannot be shown as a line, so the file's
        // whole current diff is reviewed, and nothing else (#2872).
        expect(result.files).toEqual([file('src/pay.ts', after)]);
        expect(result.unchangedFiles).toEqual([]);
        expect(result.revertedFiles).toEqual(['src/pay.ts']);
        expect(result.hunksKept).toBe(1);
    });

    it('keeps the interdiff for the other files when an amend edits one reviewed line (#2872)', () => {
        const reviewedA = hunk(
            '@@ -0,0 +1,5 @@',
            '+export function a(order) {',
            '+  if (!order) return;',
            '+  log(order.id);',
            '+  return order;',
            '+}',
        );
        const amendedA = hunk(
            '@@ -0,0 +1,5 @@',
            '+export function a(order) {',
            '+  if (!order) return;',
            '+  log(order.id, "paid");',
            '+  return order;',
            '+}',
        );
        const reviewedB = hunk(
            '@@ -0,0 +1,2 @@',
            '+export const b = 1;',
            '+log(b);',
        );

        const result = rebaseInterdiff(
            [file('src/a.ts', amendedA), file('src/b.ts', reviewedB)],
            [file('src/a.ts', reviewedA), file('src/b.ts', reviewedB)],
        );

        expect(result.files).toEqual([file('src/a.ts', amendedA)]);
        expect(result.revertedFiles).toEqual(['src/a.ts']);
        expect(result.partialFiles).toEqual([]);
        expect(result.unchangedFiles).toEqual(['src/b.ts']);
    });

    it('reviews nothing for a stacked PR whose earlier diff still carried the lower branch (#2872)', () => {
        // Read against a rewritten lower branch, the earlier diff of the
        // upper PR holds the lower PR's file too. That file is not in the PR
        // now, so there is nothing of it to review, as on a normal push.
        const upper = hunk('@@ -0,0 +1 @@', '+export const upper = 1;');
        const lower = hunk('@@ -0,0 +1 @@', '+export const lower = 1;');

        const result = rebaseInterdiff(
            [file('upper.ts', upper)],
            [file('lower.ts', lower), file('upper.ts', upper)],
        );

        expect(result.files).toEqual([]);
        expect(result.unchangedFiles).toEqual(['upper.ts']);
        expect(result.revertedFiles).toEqual(['lower.ts']);
    });

    it('names a file whose changes the push took out of the PR diff entirely', () => {
        const before = hunk(
            '@@ -1,3 +1,4 @@ function pay()',
            ' const order = find(id);',
            '+if (!order) return;',
            ' }',
        );

        const result = rebaseInterdiff([], [file('src/pay.ts', before)]);

        expect(result.files).toEqual([]);
        expect(result.revertedFiles).toEqual(['src/pay.ts']);
    });

    it('names a file when a removed base line comes back', () => {
        const before = hunk('@@ -1,3 +1,2 @@', ' a', '-old', ' c');
        const after = hunk('@@ -1,3 +1,2 @@', ' a', ' c');

        const result = rebaseInterdiff(
            [file('src/a.ts', after)],
            [file('src/a.ts', before)],
        );

        expect(result.revertedFiles).toEqual(['src/a.ts']);
    });

    it('names a file when a change moved, since a move and a removal read alike', () => {
        const before = hunk(
            '@@ -10,3 +10,4 @@ function a()',
            ' const x = 1;',
            '+newCall();',
            ' return x;',
        );
        const after = hunk(
            '@@ -40,3 +40,4 @@ function b()',
            ' const z = 1;',
            '+newCall();',
            ' return z;',
        );

        const result = rebaseInterdiff(
            [file('src/a.ts', after)],
            [file('src/a.ts', before)],
        );

        // From the two diffs alone a move is indistinguishable from a line
        // removed here and an identical one added there (#2319): the file is
        // named and reviewed whole.
        expect(result.files).toEqual([file('src/a.ts', after)]);
        expect(result.revertedFiles).toEqual(['src/a.ts']);
    });

    it('does not name a file when only the context around a change was edited', () => {
        const before = hunk(
            '@@ -10,3 +10,4 @@ function a()',
            ' const x = 1;',
            '+call();',
            ' return x;',
        );
        const after = hunk(
            '@@ -10,3 +10,4 @@ function a()',
            ' const x = 2;',
            '+call();',
            ' return x;',
        );

        const result = rebaseInterdiff(
            [file('src/a.ts', after)],
            [file('src/a.ts', before)],
        );

        // The change is still there, only its neighbours moved: the hunk is
        // reviewed again, but it is not a removal (#2319 review finding).
        expect(result.revertedFiles).toEqual([]);
        expect(result.files).toHaveLength(1);
    });

    it('names a file whose patch is empty now, when it carried changes before', () => {
        const before = hunk('@@ -1,3 +1,4 @@', ' a', '+guard();', ' c');
        const renamed: FileChange = {
            ...file('src/b.ts', ''),
            previous_filename: 'src/a.ts',
        };

        const result = rebaseInterdiff([renamed], [file('src/a.ts', before)]);

        // A rename with no content change has no patch to compare, and the
        // changes it carried before must not go unreported.
        expect(result.revertedFiles).toEqual(['src/b.ts']);
        expect(result.files).toHaveLength(1);
    });

    it('names a file it could not read that left the PR apart from the reverted ones (#2896)', () => {
        const before = hunk('@@ -1,3 +1,4 @@', ' a', '+guard();', ' c');

        const result = rebaseInterdiff(
            [file('src/a.ts', before)],
            [file('src/a.ts', before), file('logo.png', undefined)],
        );

        // Nothing to review is left, yet the PR lost a file whose change
        // could not be read.
        expect(result.files).toEqual([]);
        expect(result.revertedFiles).toEqual([]);
        expect(result.droppedFiles).toEqual(['logo.png']);
    });

    it('reviews whole a file that lost a line without running the bounded comparison', () => {
        const big = (prefix: string) =>
            Array.from({ length: 5000 }, (_, i) => `+${prefix}${i}`);
        const before = hunk('@@ -0,0 +1,5001 @@', '+guard();', ...big('old'));
        const after = hunk('@@ -0,0 +1,5000 @@', ...big('new'));

        const result = rebaseInterdiff(
            [file('src/a.ts', after)],
            [file('src/a.ts', before)],
        );

        // The removal is reported whatever the comparison would do (#2319
        // review finding), and a file reviewed whole is not compared at all.
        expect(result.revertedFiles).toEqual(['src/a.ts']);
        expect(result.files).toEqual([file('src/a.ts', after)]);
        expect(result.uncomparedFiles).toEqual([]);
    });
});

describe('completePatch', () => {
    it('takes a patch whose hunks carry the lines their headers count', () => {
        expect(
            completePatch(
                `${hunk('@@ -1,3 +1,4 @@ fn', ' a', '-b', '+B', '+C', ' c')}\n${hunk('@@ -10 +11 @@', '-x', '+y')}\n`,
            ),
        ).toBe(true);
    });

    it('takes the headers the diff library writes before the first hunk', () => {
        expect(
            completePatch(
                [
                    'Index: a.ts',
                    '===================================================================',
                    '--- a.ts',
                    '+++ a.ts',
                    '@@ -1,2 +1,2 @@',
                    '-a',
                    '+b',
                    ' c',
                    '\\ No newline at end of file',
                ].join('\n'),
            ),
        ).toBe(true);
    });

    it('refuses a hunk short of the lines its header counts, even with a final newline', () => {
        // -1,3 +1,3 carrying two lines a side: the final newline is not a
        // context line standing in for the third.
        expect(completePatch(`${hunk('@@ -1,3 +1,3 @@', ' a', ' b')}\n`)).toBe(
            false,
        );
    });

    it('takes context lines a host sent without their leading space', () => {
        expect(
            completePatch(hunk('@@ -1,3 +1,3 @@', ' a', '', '-b', '+B')),
        ).toBe(true);
        expect(
            completePatch(`${hunk('@@ -1,2 +1,2 @@', '-b', '+B', '')}\n`),
        ).toBe(true);
    });

    it('refuses a hunk cut short or longer than its header counts', () => {
        expect(completePatch(hunk('@@ -1,3 +1,3 @@', ' a', '-b', '+B'))).toBe(
            false,
        );
        expect(
            completePatch(
                hunk('@@ -1,2 +1,2 @@', ' a', '-b', '+B', ' c', ' d'),
            ),
        ).toBe(false);
        expect(
            completePatch(
                `${hunk('@@ -1,2 +1,2 @@', '-b', '+B')}\n${hunk('@@ -9,2 +9,2 @@', ' x', '-y', '+Y', ' z')}`,
            ),
        ).toBe(false);
    });

    it('has nothing to check without a patch', () => {
        expect(completePatch(undefined)).toBe(true);
    });
});
