/**
 * Specs linked to a custom agent by path pattern (#2921): which files a
 * pattern makes a spec, and which of them belong to the pull request under
 * review. Fixture domain: an invented refunds service kept spec-driven.
 */
import {
    matchingSpecPattern,
    specBelongsToPullRequest,
    specGlob,
    specLiteralPrefix,
} from './spec-pattern';

const OPENSPEC = 'openspec/changes/**';
const SPEC = 'openspec/changes/add-refunds/specs/refunds/spec.md';

describe('spec patterns', () => {
    it('reads a path with no glob as the folder it names', () => {
        expect(specGlob('openspec/changes')).toBe('openspec/changes/**');
        expect(specGlob('openspec/changes/')).toBe('openspec/changes/**');
        expect(specGlob(OPENSPEC)).toBe(OPENSPEC);
        expect(specGlob('./specs/*/spec.md')).toBe('specs/*/spec.md');
    });

    it('takes the folders before the first glob segment as its literal prefix', () => {
        expect(specLiteralPrefix(OPENSPEC)).toBe('openspec/changes');
        expect(specLiteralPrefix('openspec/changes')).toBe('openspec/changes');
        expect(specLiteralPrefix('specs/*/spec.md')).toBe('specs');
        expect(specLiteralPrefix('.kiro/specs/**/requirements.md')).toBe(
            '.kiro/specs',
        );
        expect(specLiteralPrefix('**/spec.md')).toBe('');
        expect(specLiteralPrefix('packages/@app/specs/**')).toBe(
            'packages/@app/specs',
        );
        expect(specLiteralPrefix('specs/@(draft|ready)/**')).toBe('specs');
    });

    it('matches a document file under a linked pattern', () => {
        expect(matchingSpecPattern(SPEC, [OPENSPEC])).toBe(OPENSPEC);
        expect(
            matchingSpecPattern('./openspec/changes/add-refunds/tasks.md', [
                OPENSPEC,
            ]),
        ).toBe(OPENSPEC);
        expect(
            matchingSpecPattern('specs/003-refunds/plan.md', [
                OPENSPEC,
                'specs',
            ]),
        ).toBe('specs');
    });

    it.each([
        ['a code file', 'openspec/changes/add-refunds/refunds.ts'],
        ['a contract in YAML', 'openspec/changes/add-refunds/openapi.yaml'],
        ['a Cursor rule file', 'openspec/changes/add-refunds/rule.mdc'],
        ['a file outside the pattern', 'docs/refunds.md'],
        ['the pattern folder itself', 'openspec/changes'],
    ])('never makes %s a spec', (_what, file) => {
        expect(matchingSpecPattern(file, [OPENSPEC])).toBeUndefined();
    });

    it('matches nothing without a linked pattern', () => {
        expect(matchingSpecPattern(SPEC, [])).toBeUndefined();
    });
});

describe('a spec belongs to the pull request', () => {
    const pr = (files: string[], text = '') => ({ files, text });

    it('when the pull request changes it', () => {
        expect(specBelongsToPullRequest(SPEC, OPENSPEC, pr([SPEC]))).toBe(true);
        expect(
            specBelongsToPullRequest(SPEC, OPENSPEC, pr([`./${SPEC}`])),
        ).toBe(true);
    });

    it('when its title or description names the file', () => {
        expect(
            specBelongsToPullRequest(
                SPEC,
                OPENSPEC,
                pr([], `Implements ${SPEC}.`),
            ),
        ).toBe(true);
    });

    it('when its description names a folder of it below the literal prefix', () => {
        for (const text of [
            'Implements openspec/changes/add-refunds',
            'Phase 2 of `openspec/changes/add-refunds/`.',
            'See ./openspec/changes/add-refunds/specs for the contract',
            '(openspec/changes/add-refunds)',
        ]) {
            expect(specBelongsToPullRequest(SPEC, OPENSPEC, pr([], text))).toBe(
                true,
            );
        }
    });

    it('when its description names a file in a folder of it, which names that folder', () => {
        for (const text of [
            'Implements [proposal](openspec/changes/add-refunds/proposal.md)',
            'See openspec/changes/add-refunds/tasks.md for the plan.',
            'Notes in openspec/changes/add-refunds/specs/refunds/.notes.txt',
        ]) {
            expect(specBelongsToPullRequest(SPEC, OPENSPEC, pr([], text))).toBe(
                true,
            );
        }
        expect(
            specBelongsToPullRequest(
                'openspec/changes/archive/2026-06-10-add-ledger/specs/ledger/spec.md',
                OPENSPEC,
                pr(
                    [],
                    'Reverts openspec/changes/archive/2026-06-10-add-ledger/proposal.md',
                ),
            ),
        ).toBe(true);
    });

    it('not when it only shares the pattern with a changed file', () => {
        expect(
            specBelongsToPullRequest(
                SPEC,
                OPENSPEC,
                pr(['openspec/changes/archive/2026-06-10-add-ledger/tasks.md']),
            ),
        ).toBe(false);
        expect(
            specBelongsToPullRequest(
                SPEC,
                OPENSPEC,
                pr(['openspec/changes/add-refunds/tasks.md']),
            ),
        ).toBe(false);
    });

    it('not when the description names only the literal prefix', () => {
        expect(
            specBelongsToPullRequest(
                SPEC,
                OPENSPEC,
                pr([], 'Specs live in openspec/changes as usual.'),
            ),
        ).toBe(false);
    });

    it('not when the description names the archive folder, which holds changes and is none', () => {
        const archived =
            'openspec/changes/archive/2026-06-10-add-ledger/specs/ledger/spec.md';
        for (const text of [
            'Moves finished work to openspec/changes/archive after merge.',
            'See `openspec/changes/archive/` for older changes',
            'Rules in openspec/changes/archive/README.md',
        ]) {
            expect(
                specBelongsToPullRequest(archived, OPENSPEC, pr([], text)),
            ).toBe(false);
        }
    });

    it('not when the description names a file of the literal prefix', () => {
        expect(
            specBelongsToPullRequest(
                SPEC,
                OPENSPEC,
                pr([], 'How changes work: openspec/changes/README.md'),
            ),
        ).toBe(false);
    });

    it('not when the description names a file of another folder', () => {
        for (const text of [
            'See openspec/changes/add-refunds-v2/proposal.md',
            'See openspec/changes/add-refunds/specs/fees/proposal.md',
        ]) {
            expect(specBelongsToPullRequest(SPEC, OPENSPEC, pr([], text))).toBe(
                false,
            );
        }
    });

    it('not when the named folder only starts the same way', () => {
        const other = 'openspec/changes/add-refunds-v2/specs/refunds/spec.md';
        expect(
            specBelongsToPullRequest(
                other,
                OPENSPEC,
                pr([], 'Implements openspec/changes/add-refunds'),
            ),
        ).toBe(false);
        expect(
            specBelongsToPullRequest(
                SPEC,
                OPENSPEC,
                pr([], 'Implements openspec/changes/add-refunds-v2'),
            ),
        ).toBe(false);
        expect(
            specBelongsToPullRequest(
                SPEC,
                OPENSPEC,
                pr([], 'Implements vendor/openspec/changes/add-refunds'),
            ),
        ).toBe(false);
    });

    it('not when the description names a path inside a folder of it, which names that path only', () => {
        const archived =
            'openspec/changes/archive/2026-06-10-add-ledger/specs/ledger/spec.md';
        for (const text of [
            'Follows openspec/changes/archive/2026-07-01-add-fees',
            'Follows openspec/changes/archive/2026-07-01-add-fees/specs/fees/spec.md',
        ]) {
            expect(
                specBelongsToPullRequest(archived, OPENSPEC, pr([], text)),
            ).toBe(false);
        }
        expect(
            specBelongsToPullRequest(
                SPEC,
                OPENSPEC,
                pr([], 'See openspec/changes/add-refunds/specs/fees/spec.md'),
            ),
        ).toBe(false);
    });

    it('not when nothing in the pull request points at it', () => {
        expect(specBelongsToPullRequest(SPEC, OPENSPEC, pr([], ''))).toBe(
            false,
        );
    });
});
