import { recipeOutsideRepository } from '@libs/runtime/contracts/runtime-commands';
import { addExposeFix, type BlockerFixView, type BlockerInput, classifyBlockerWithRule, fullEvidenceOf, KODY_FIX_PREFIX } from '@libs/runtime/blockers/catalog';
import { BLOCKER_KINDS, exposeNeedSentence } from '@libs/runtime/contracts/enums';
import { type Lesson, lessonsFor } from '@libs/runtime/blockers/lessons';
import { applyRecipeChange } from '@libs/runtime/blockers/recipe-edit';
import { parseRecipe } from '@libs/runtime/protocol/recipe';
import type { EnvironmentLearnAttempt, EnvironmentLearnRecord, EnvironmentSetupRecord, RuntimeRunProjection } from '@libs/runtime/run';
import { deniedHostsBlockerInput } from '@libs/runtime/run/boot-failure';

import { type EnvironmentRepository, type RuntimeLessonReader } from '../../domain/ports';
import type { RuntimeBlockerFixView, RuntimeBlockerGroupView, RuntimeMembershipBlockerGroupView } from '@libs/runtime/contracts/views/environments';

/** The recipe text the setup read, when the worker kept it (never shown as is; only the diff of a fix). */
// An inferred, authored or submitted recipe is not on the default branch yet: a one-field fix PR waits for the recipe PR.
const recipeText = (setup: EnvironmentSetupRecord | null) =>
    setup?.recipe?.state === 'found' && !recipeOutsideRepository(setup.recipe.origin) ? setup.recipe.content : undefined;

/** A catalog fix for the product: a recipe change becomes its diff, or plain guidance when it cannot be made by a PR. */
export function fixView(fix: BlockerFixView, recipe?: { text?: string; path?: string }): RuntimeBlockerFixView {
    const { recipeChange, ...rest } = fix;
    if (!recipeChange) return rest;
    if (!recipe?.text) {
        return { ...rest, who: 'dev', detail: `${rest.detail ?? ''} Kodus read no recipe for this environment, so the change is not offered as a PR.`.trim() };
    }
    const edit = applyRecipeChange(recipe.text, recipeChange, recipe.path);
    if ('error' in edit) return { ...rest, who: 'dev', detail: `${rest.detail ?? ''} Not offered as a PR: ${edit.error}.`.trim() };
    return { ...rest, recipeDiff: edit.diff };
}

const EXPOSE_SERVICE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** What the recipe's services.expose lists; none when there is no recipe or it does not load. */
function parseRecipeExpose(text: string | undefined): Array<{ service: string; port: number }> {
    if (!text) return [];
    const parsed = parseRecipe(text);
    return parsed.ok ? parsed.recipe.expose : [];
}

/** The verdicts of a Run whose machines booted (could_not_boot is the one that did not). */
const BOOTED_STATES: ReadonlySet<string> = new Set(['no_regressions', 'regression', 'partly_tested', 'nothing_to_test']);

const KINDS: ReadonlySet<string> = new Set(BLOCKER_KINDS);

// A hub transport failure can be the entire reason on older Runs, with no kind prefix.
const HUB_ERROR = /\bhub\s+\/internal\//i;
const PLATFORM_TITLE = 'Kodus Runtime had a temporary platform error while starting the environment';

function customerBlocker(input: BlockerInput, fullEvidence = false) {
    const internal = HUB_ERROR.test(input.message) && ['platform', 'unknown'].includes(input.kind);
    const { blocker: c, rule } = classifyBlockerWithRule(internal
        ? { kind: 'platform', signature: 'runtime_start_failed', message: PLATFORM_TITLE }
        : input);
    const platform = c.kind === 'platform';
    let evidence = fullEvidence && !platform ? fullEvidenceOf(input, c) : c.evidence;
    if (platform) {
        const status = /\banswered ([45]\d{2})\b/.exec(input.message)?.[1];
        if (internal || rule === 'fallback' || rule === 'setup_signature') c.title = PLATFORM_TITLE;
        if (!/^[a-z0-9_:.-]{1,100}$/i.test(c.signature) || /cell-[a-f0-9-]{8,}/i.test(c.signature)) c.signature = 'runtime_start_failed';
        evidence = { lines: status ? [`Runtime service returned HTTP ${status}.`] : [c.title] };
    }
    return { ...c, evidence };
}

export function setupBlockerView(input: EnvironmentSetupRecord['blockers'][number]) {
    const card = customerBlocker(input);
    return card.kind === 'platform' ? { ...input, kind: card.kind, signature: card.signature, message: card.title } : input;
}

/**
 * The blockers a could_not_boot Run's reason names: the orchestrator writes
 * them as `kind:signature`, joined by ", ". A reason that names no known kind
 * is one blocker of its own, as before.
 */
export function runReasonBlockers(reason: string | undefined): Array<{ kind: string; signature: string; message: string }> {
    const text = (reason ?? 'could_not_boot').slice(0, 500);
    if (HUB_ERROR.test(text) && /^(?:platform:|unknown:)?hub\s/i.test(text)) {
        return [{ kind: 'platform', signature: 'runtime_start_failed', message: text }];
    }
    const parts = text.split(/, (?=[a-z_]+:)/).map((p) => {
        const i = p.indexOf(':');
        return i > 0 && KINDS.has(p.slice(0, i)) && p.length > i + 1 ? { kind: p.slice(0, i), signature: p.slice(i + 1), message: text } : undefined;
    });
    return parts.every((p) => p) ? (parts as Array<{ kind: string; signature: string; message: string }>) : [{ kind: 'unknown', signature: text, message: text }];
}

/**
 * The environment's blockers grouped by signature, read by the catalog
 * (docs §4): the latest setup's blockers, with its failure bundle, and the
 * reasons of its could_not_boot Runs. Classified on every read, so a better
 * catalog applies to what was already recorded. `fullEvidence` gives a failed
 * build or boot the failing step and its output (evidence.ts) instead of one
 * line: for a developer's coding agent, not for the Runtime page.
 */
export function blockerGroups(
    setup: EnvironmentSetupRecord | null,
    runs: RuntimeRunProjection[],
    memory?: { lessons: Lesson[]; organizationId: string; repositoryId: string },
    options: { fullEvidence?: boolean } = {},
) {
    const groups = new Map<string, RuntimeBlockerGroupView & { recipeChanges: Map<string, BlockerFixView['recipeChange']> }>();
    const recipe = { text: recipeText(setup), path: setup?.recipe?.path };
    const before = (a?: string, b?: string) => !!a && !!b && Date.parse(a) < Date.parse(b);
    const cleanRuns = runs.filter((r) => BOOTED_STATES.has(r.state) && !r.bootFailure);
    const setupOkAt = setup?.state === 'active' ? setup.finishedAt ?? setup.updatedAt : undefined;
    const add = (input: { kind: string; signature: string; message: string; bundle?: EnvironmentSetupRecord['failureBundle'] }, at?: string, pr?: number) => {
        const c = customerBlocker(input, options.fullEvidence);
        const platform = c.kind === 'platform';
        const recovery = [
            ...(platform || pr === undefined ? [setupOkAt] : []),
            ...cleanRuns.filter((r) => platform || pr === undefined || r.prNumber === pr).map((r) => r.finishedAt ?? r.updatedAt ?? r.requestedAt),
        ].filter((t): t is string => c.kind !== 'security_violation' && before(at, t)).sort((a, b) => Date.parse(b) - Date.parse(a))[0];
        const g = groups.get(c.signature) ?? {
            signature: c.signature,
            kind: c.kind,
            title: c.title,
            count: 0,
            state: 'fixed' as 'open' | 'fixed',
            evidence: c.evidence,
            ...(!platform && c.kind !== 'security_violation' ? { agentPrompt: [
                `Diagnose this environment startup failure: ${c.title}`,
                `Inspect ${recipe.path ?? '.kodus/workspace.yaml'} and the app it starts.`,
                c.fixes.find((fix) => fix.who === 'dev')?.detail,
                'Apply the smallest repository or recipe change that addresses the cause and verify that the app starts.',
            ].filter(Boolean).join('\n') } : {}),
            fixes: c.fixes.map((f) => fixView(f, recipe)),
            recipeChanges: new Map(c.fixes.filter((f) => f.recipeChange).map((f) => [f.id, f.recipeChange])),
        };
        g.count += 1;
        if (!recovery) {
            g.state = 'open';
            delete g.resolvedAt;
        } else if (g.state === 'fixed' && (!g.resolvedAt || before(g.resolvedAt, recovery))) {
            g.resolvedAt = recovery;
        }
        if (!g.lastAt || before(g.lastAt, at)) {
            g.lastAt = at;
            g.lastPr = pr;
        }
        groups.set(c.signature, g);
    };
    for (const b of setup?.blockers ?? []) add({ kind: b.kind, signature: b.signature, message: b.message, bundle: setup?.failureBundle }, b.at);
    // The fix Kody's learn loop proved (two clean boots) comes first on its card, as a one-field recipe PR (a repository recipe only:
    // an inferred one is proposed whole by the recipe PR).
    const proven = setup?.learn?.proven;
    const target = proven && proven.origin === 'repository' ? groups.get(proven.signature) : undefined;
    if (proven && target) {
        const fix: BlockerFixView = {
            id: `${KODY_FIX_PREFIX}${proven.fix.id}`,
            action: proven.fix.action,
            who: 'dev',
            label: `${proven.fix.label} (Kody's fix)`,
            detail: `Kody tried this change on ${proven.cleanBoots} clean machines and the app answered every time. Opens a PR on the recipe with the one-field change.`,
            recipeChange: proven.change,
        };
        target.fixes = [fixView(fix, recipe), ...target.fixes];
        target.recipeChanges.set(fix.id, proven.change);
    }
    for (const r of runs.filter((x) => x.state === 'could_not_boot')) {
        for (const input of runReasonBlockers(r.reason)) add(input, r.finishedAt ?? r.updatedAt ?? r.requestedAt, r.prNumber);
    }
    // A PR boot the egress proxy stopped (D7, 2026-11-18): the hosts the proxy denied the PR and not the base, as the
    // "approve this host" card. Read from the boot failure's deniedHosts (the hub's record), never the PR's output.
    for (const r of runs) {
        const hosts = r.bootFailure?.side === 'pr' ? r.bootFailure.deniedHosts : undefined;
        if (!hosts?.length || r.state === 'regression') continue;
        const at = r.bootFailure!.at;
        add(deniedHostsBlockerInput(hosts, at), at, r.prNumber);
    }
    // A finished Run whose planner needed a service port the recipe does not expose (the worker checked the service booted and the
    // port is not exposed): one card per service and port, with the one-entry recipe fix. Like the host card above, it is raised
    // from the Run's record. It is never cleared by a later Run (a Run that booted says nothing about a port it still lacks): it goes
    // when the recipe exposes the port, which the diff of the fix is computed from.
    const exposed = parseRecipeExpose(recipe.text);
    for (const r of runs) {
        const seen = new Set<string>();
        for (const u of r.uncovered ?? []) {
            const t = u.noProbeCause === 'target_not_exposed' ? u.unreachableTarget : undefined;
            if (!t || !EXPOSE_SERVICE.test(t.service) || seen.has(`${t.service}:${t.port}`)) continue;
            seen.add(`${t.service}:${t.port}`);
            if (exposed.some((e) => e.service === t.service && e.port === t.port)) continue;
            const signature = `expose:${t.service}:${t.port}`;
            const fix = addExposeFix(t.service, t.port);
            const at = r.finishedAt ?? r.updatedAt;
            const g = groups.get(signature) ?? {
                signature,
                kind: 'recipe_outdated' as const,
                title: exposeNeedSentence(t),
                count: 0,
                state: 'open' as 'open' | 'fixed',
                evidence: { lines: [`services.expose has no entry for ${t.service}:${t.port}`], service: t.service },
                fixes: [fixView(fix, recipe)],
                recipeChanges: new Map([[fix.id, fix.recipeChange]]),
            };
            g.count += 1;
            if (!g.lastAt || (at && at > g.lastAt)) {
                g.lastAt = at;
                if (r.prNumber !== undefined) g.lastPr = r.prNumber;
            }
            groups.set(signature, g);
        }
    }
    // What worked before comes first (ADR-018); the catalog's order stays among the rest.
    if (memory?.lessons.length) {
        for (const g of groups.values()) {
            const known = lessonsFor(memory.lessons, { organizationId: memory.organizationId, repositoryId: memory.repositoryId, signature: g.signature });
            if (!known.length) continue;
            g.fixes = g.fixes.map((f) => {
                const l = known.filter((x) => x.fix.id === f.id).sort((a, b) => (a.scope === b.scope ? b.helped - a.helped : a.scope === 'repo' ? -1 : 1))[0];
                return l ? { ...f, learned: { lessonId: l.lessonId, scope: l.scope, helped: l.helped, lastAt: l.lastAt } } : f;
            });
            g.fixes = [...g.fixes.filter((f) => f.learned), ...g.fixes.filter((f) => !f.learned)];
        }
    }
    for (const g of groups.values()) {
        const tried = triedOn(setup?.learn, g.signature);
        if (tried.length) g.tried = tried;
    }
    // The open ones first, each by how often it was seen.
    return [...groups.values()].sort((a, b) => Number(a.state === 'fixed') - Number(b.state === 'fixed') || b.count - a.count);
}

/** Why Kodus did not try a hypothesis Kody sent, in the dev's words (EnvironmentLearnAttempt.refusal). */
const REFUSED: Record<NonNullable<EnvironmentLearnAttempt['refusal']>, string> = {
    not_json: 'its answer was not a change Kodus could read',
    not_allowed: 'it was a change Kodus does not make on its own',
    not_in_evidence: 'it named a value that is not in the evidence',
    already_set: 'the recipe already had it',
    not_higher: 'it did not raise the current value',
    unknown_service: 'it named a service the recipe does not have',
    duplicate: 'it repeated an earlier try',
    edit_failed: 'the recipe could not take the edit',
};

/**
 * Blocker.tried (docs §5): each attempt of the learn loop on this signature, the earlier setups' included,
 * oldest first, as one line a dev reads: the change and how its boot ended.
 */
export function triedOn(learn: EnvironmentLearnRecord | undefined, signature: string): string[] {
    return (learn?.attempts ?? [])
        .filter((a) => a.signature === signature)
        .sort((a, b) => a.at.localeCompare(b.at) || a.n - b.n)
        .map((a) => {
            if (a.result === 'refused' || !a.fix) return `A change Kody proposed was not tried: ${a.refusal ? REFUSED[a.refusal] : 'it was not a change Kodus could try'}`;
            const ended = {
                trying: 'booting now',
                booted: `booted on ${a.cleanBoots ?? 2} clean machines`,
                booted_once: 'booted once, then not on the second clean machine',
                blocked: a.blocker && a.blocker.signature !== signature ? `blocked by something else (${a.blocker.title})` : `still blocked${a.blocker ? ` (${a.blocker.title})` : ''}`,
            }[a.result];
            return `${a.fix.label}: ${ended}`;
        });
}

/** The lessons that may apply to this environment's repo, or none when the store is unreachable (the cards still show). */
export async function memoryFor(reader: RuntimeLessonReader | undefined, env: { organizationId: string; repositoryId: string }) {
    const lessons = reader ? await reader.listByOrganization(env.organizationId).catch(() => []) : [];
    return { lessons, organizationId: env.organizationId, repositoryId: env.repositoryId };
}

/**
 * What the committed recipe's services.needs asks for that the environment
 * does not hold: a connected repository that is not one of its repositories
 * ("Add <repo> to this environment"), or one Kodus is not connected to
 * ("Connect <repo>"). Read from the recipe the latest setup read on the
 * default branch, against the repositories as they are now, so adding the
 * repository clears the card at once. A recipe Kodus inferred or Kody wrote
 * is not committed, and says nothing here.
 */
export function membershipBlockerGroups(
    setup: EnvironmentSetupRecord | null,
    members: ReadonlyArray<Pick<EnvironmentRepository, 'repositoryId' | 'repositoryName' | 'fullName'>>,
    connected: ReadonlyArray<{ repositoryId: string; repositoryName: string }>,
): RuntimeMembershipBlockerGroupView[] {
    const text = recipeText(setup);
    if (!text) return [];
    const parsed = parseRecipe(text);
    if (!parsed.ok || !parsed.recipe.needs?.length) return [];
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    const groups: RuntimeMembershipBlockerGroupView[] = [];
    for (const need of parsed.recipe.needs) {
        if (members.some((m) => same(m.fullName, need.repo) || same(m.repositoryName, need.repo))) continue;
        const repo = connected.find((r) => same(r.repositoryName, need.repo));
        const evidence = { lines: [`services.needs: - repo: ${need.repo} (alias ${need.alias})`] };
        const agentPrompt = `Check services.needs in ${setup?.recipe?.path ?? '.kodus/workspace.yaml'} for ${need.repo} (alias ${need.alias}). Correct the repository reference if needed, or explain how to connect and add the dependency to this environment.`;
        groups.push(
            repo
                ? {
                      signature: `needs_member:${need.repo.toLowerCase()}`,
                      kind: 'other_repo',
                      title: `The recipe needs ${need.repo}, which is not part of this environment`,
                      agentPrompt,
                      count: 1,
                      ...(setup?.updatedAt ? { lastAt: setup.updatedAt } : {}),
                      state: 'open',
                      evidence,
                      fixes: [
                          {
                              id: `add_repository:${repo.repositoryId}`,
                              action: 'add_repository',
                              who: 'one_click',
                              label: `Add ${need.repo} to this environment`,
                              detail: `Boots it beside this repository at ws/${need.alias}, at its default branch, and asks for a setup.`,
                              repositoryId: repo.repositoryId,
                              repository: need.repo,
                              alias: need.alias,
                          },
                      ],
                  }
                : {
                      signature: `needs_connection:${need.repo.toLowerCase()}`,
                      kind: 'other_repo',
                      title: `The recipe needs ${need.repo}, which is not connected to Kodus`,
                      agentPrompt,
                      count: 1,
                      ...(setup?.updatedAt ? { lastAt: setup.updatedAt } : {}),
                      state: 'open',
                      evidence,
                      fixes: [
                          {
                              id: `connect_repository:${need.repo.toLowerCase()}`,
                              action: 'connect_repository',
                              who: 'settings',
                              label: `Connect ${need.repo} to Kodus`,
                              detail: `Add ${need.repo} to the repositories of the Git integration, then add it to this environment.`,
                              repository: need.repo,
                          },
                      ],
                  },
        );
    }
    return groups;
}
