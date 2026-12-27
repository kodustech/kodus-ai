import { isAnsweredSkip, renderSkippedTriggerReply, SKIPPED_TRIGGER_REPLIES, type SkippedSetupState } from './render-skipped-trigger';

const SETUP_STATES: SkippedSetupState[] = ['setting_up', 'blocked', 'not_set_up', 'unknown'];

const answered = [
    ...Object.keys(SKIPPED_TRIGGER_REPLIES).map((reason) => [reason, renderSkippedTriggerReply(reason)] as const),
    ...SETUP_STATES.map((state) => [`environment_not_ready:${state}`, renderSkippedTriggerReply('environment_not_ready', state)] as const),
].filter((entry): entry is readonly [string, string] => entry[1] !== null);

describe('the answer to a skipped @kody runtime', () => {
    it.each(answered)('%s: one line, why nothing ran then one action, with any mention in code', (_reason, line) => {
        expect(line).not.toContain('\n');
        expect(line.split(/(?<=[.;])\s+/)).toHaveLength(2);
        // A bare @name would notify that account; outside backticks there is none.
        expect(line.replace(/`[^`]*`/g, '')).not.toMatch(/@\w/);
        expect(line).not.toMatch(/sorry|unfortunately/i);
    });

    it('stays silent for a commenter who may not ask, and for a reason it does not know', () => {
        expect(renderSkippedTriggerReply('commenter_not_allowed')).toBeNull();
        expect(renderSkippedTriggerReply('a_reason_added_later')).toBeNull();
    });

    // A developer told "it is off" got no way to the switch: the answer links
    // to the place it names when Kodus's address is known, and stays two sentences.
    it('links the off answer to the repository settings, and the no-environment answer to the environments', () => {
        const links = { settings: 'https://app.test/settings/code-review/r1/kody-runtime', environments: 'https://app.test/runtime/environments' };
        const off = renderSkippedTriggerReply('off', undefined, links)!;
        expect(off).toContain('(https://app.test/settings/code-review/r1/kody-runtime)');
        expect(off.split(/(?<=[.;])\s+/)).toHaveLength(2);
        expect(renderSkippedTriggerReply('no_environment', undefined, links)).toContain('(https://app.test/runtime/environments)');
        expect(renderSkippedTriggerReply('environment_not_ready', 'blocked', links)).toContain('(https://app.test/runtime/environments)');
        expect(renderSkippedTriggerReply('off')).toBe(SKIPPED_TRIGGER_REPLIES.off);
    });

    // The admin who must fix a broken Git connection is sent to the Git settings, not told the Runtime is off.
    it('links the broken Git connection answers to the Git settings, with no internal detail', () => {
        const links = { git: 'https://app.test/settings/git' };
        for (const reason of ['repository_unreachable', 'pat_connection']) {
            const line = renderSkippedTriggerReply(reason, undefined, links)!;
            expect(line).toContain('(https://app.test/settings/git)');
            expect(line.split(/(?<=[.;])\s+/)).toHaveLength(2);
            expect(line).not.toMatch(/token:|ghs_|installation id|\b404\b/i);
        }
    });
});

// An environment whose setup is active but has no baked image used to be answered as "could not pin every
// repository": it has its own reason and its own words (run-request-builder.service.ts EnvironmentNotPreparedException).
describe('the answer when the environment has no prepared image', () => {
    it('says the environment is still being prepared, not that repositories could not be pinned', () => {
        const line = renderSkippedTriggerReply('environment_not_prepared')!;
        expect(line).toMatch(/no prepared image yet/);
        expect(line).toMatch(/still be preparing/);
        expect(line).not.toMatch(/pin/i);
        expect(renderSkippedTriggerReply('workspace_unresolved')).toMatch(/pin every repository/);
        expect(renderSkippedTriggerReply('environment_not_prepared', undefined, { environments: 'https://app.test/runtime/environments' })).toContain('(https://app.test/runtime/environments)');
    });
});

// The base is the tip of the branch the PR targets: for a PR into a release branch, or one stacked on a feature
// branch, "update the branch with the default branch" does not move it, and the author got the same skip again.
describe('the answer when the base predates the recipe', () => {
    it('names the branch the PR targets, never the default branch, and says that branch needs the compose files first', () => {
        const line = renderSkippedTriggerReply('base_predates_recipe', undefined, {}, { baseBranch: 'release/1.2' })!;
        expect(line).toContain('Once `release/1.2` has the recipe\'s compose files, update this branch with it');
        expect(line).not.toContain('default branch');
        expect(line.split(/(?<=[.;])\s+/)).toHaveLength(2);
        expect(renderSkippedTriggerReply('base_predates_recipe')).toContain('Once the base branch has the recipe\'s compose files');
        expect(renderSkippedTriggerReply('base_predates_recipe')).not.toContain('default branch');
    });

    it('base_environment_changed names the base branch and asks to update this branch with it', () => {
        expect(renderSkippedTriggerReply('base_environment_changed', undefined, {}, { baseBranch: 'release/1.2', changedFile: 'deploy/compose.yml' })).toBe(
            'Kody Proof did not run because `deploy/compose.yml`, a compose file of the environment, changed in `release/1.2` since this branch was made, so the base and this pull request would boot different environments. Update this branch with `release/1.2`, then comment `@kody proof` again.',
        );
        expect(renderSkippedTriggerReply('base_environment_changed')).toBe(
            "Kody Proof did not run because the environment's compose files changed in the base branch since this branch was made, so the base and this pull request would boot different environments. Update this branch with its base branch, then comment `@kody proof` again.",
        );
        expect(isAnsweredSkip('base_environment_changed')).toBe(true);
    });

    it('keeps a branch name the author chose to one code span', () => {
        const line = renderSkippedTriggerReply('base_predates_recipe', undefined, {}, { baseBranch: 'x`@team\nhi' })!;
        expect(line).not.toContain('\n');
        expect(line.replace(/`[^`]*`/g, '')).not.toMatch(/@\w/);
    });
});
