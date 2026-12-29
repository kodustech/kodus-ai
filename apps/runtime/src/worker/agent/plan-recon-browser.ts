import { type ReconAnswer, RUN_PLAN_LIMITS, type PlannedProbe } from '@libs/runtime/contracts/run-plan';
import type { EnvError, EnvironmentRuntime } from '@libs/runtime/environment';
import type { Probe } from '@libs/runtime/probe';
import { clipChars } from '@libs/runtime/redaction';

// The rehearsal of a live plan's browser probes (planner-eval.md): each one
// plays once on base, signed in as the replay signs it in, before the plan is
// accepted. A planner reads a selector in the code and cannot see that the
// screen draws it only for an account with data: unrehearsed, every such
// probe waited 30 s for it on each round of both sides and proved nothing.

export const BROWSER_REHEARSAL_LIMITS = {
    /**
     * Plays over a whole planning (a probe that stops takes two: the play and the look at its screen). Past it, a probe is
     * not doubted: at 8, the last of seven probes expected "R$ 12.345,67" of a screen that shows "R$ 12,345.67", and the
     * replay spent three rounds to report it as failing on main already. A play that passes takes about 5 s.
     */
    plays: 14,
    /**
     * What the look at a stopped probe's screen gets past the time its steps before the stop took. The play that stopped
     * already waited for the element, so the screen has drawn; the look's own wait can only run out, and at its full
     * 30 s each doubt cost the planning over a minute. The runner keeps 5 s of it to report what it read.
     */
    lookMs: 12_000,
} as const;

/** The page's main region, or the whole page when it marks none: a navigation menu would take the whole read (512 characters). */
const MAIN_REGION = 'main, [role="main"], body:not(:has(main, [role="main"]))';
/** A text no page holds, so the read waits for the screen to finish drawing and returns what it shows then. */
const NOTHING_SHOWS_THIS = 'kody:the-screen-as-it-is';

type BrowserSpec = Extract<Probe['spec'], { kind: 'browser' }>;
type BrowserResult = Exclude<Awaited<ReturnType<EnvironmentRuntime['probe']>>, EnvError>['browser'];
type Stop = { index: number; doubt: string; shows?: string };

/** What a planning already knows of its browser probes: a plan is submitted several times, and probes share their first steps. */
export class BrowserRehearsal {
    private plays = 0;
    private readonly settled = new Set<string>();
    private readonly stops = new Map<string, Stop>();

    /**
     * What base showed of one browser probe. `prepared` carries the login; `play` sends a probe to base and gives its
     * browser result, or undefined when the machine gave none (nothing is doubted: the replay decides).
     */
    async answerOf(p: PlannedProbe, prepared: Probe, args: { added: boolean; clean: (text: string) => string; play: (probe: Probe, n: number) => Promise<BrowserResult> }): Promise<ReconAnswer> {
        const spec = p.probe.spec as BrowserSpec;
        const answer: ReconAnswer = { probeId: p.probe.id, request: 'browser', doubts: [] };
        // Everything the probe says (its clock, role, target). The login is not in it: a Run has one, and a probe cannot carry its own.
        const keyOf = (steps: BrowserSpec['steps']) => JSON.stringify([{ ...spec, steps }, p.given]);
        const whole = keyOf(spec.steps);
        // A page the PR adds is not on base. A probe that passed, or that the planner sent again after its doubt, stands as it is.
        if (args.added || this.settled.has(whole)) return answer;
        const doubted = (stop: Stop): ReconAnswer => {
            this.settled.add(whole);
            return { ...answer, ...(stop.shows ? { bodyStart: stop.shows } : {}), doubts: [stop.doubt] };
        };
        for (let n = 1; n <= spec.steps.length; n++) {
            const known = this.stops.get(keyOf(spec.steps.slice(0, n)));
            if (known) return doubted(known);
        }
        if (this.plays >= BROWSER_REHEARSAL_LIMITS.plays) return answer;
        this.plays++;
        const steps = (await args.play(prepared, 0))?.steps;
        const index = steps?.findIndex((s) => !s.ok) ?? -1;
        if (!steps) return answer;
        if (index < 0) {
            this.settled.add(whole);
            return answer;
        }
        const step = spec.steps[index];
        const [kind, value] = Object.entries(step)[0] as [string, string | string[]];
        const what = `step ${index + 1} (${kind} ${clipChars(JSON.stringify(Array.isArray(value) ? value[0] : value), 90)})`;
        let shows = steps[index].value;
        if (shows === undefined && index > 0 && this.plays < BROWSER_REHEARSAL_LIMITS.plays) {
            this.plays++;
            const before = (prepared.spec as BrowserSpec).steps.slice(0, index);
            const lead = Math.max(0, steps[index - 1].endMs - steps[0].startMs);
            const timeoutMs = Math.min(spec.timeoutMs, Math.ceil(lead * 1.5) + BROWSER_REHEARSAL_LIMITS.lookMs);
            const look = await args.play({ ...prepared, spec: { ...(prepared.spec as BrowserSpec), timeoutMs, steps: [...before, { expectText: [MAIN_REGION, NOTHING_SHOWS_THIS] }] } }, 1);
            shows = look?.steps[index]?.value;
        }
        const stop: Stop = {
            index,
            doubt: clipChars(
                args.clean(
                    steps[index].error === 'mismatch'
                        ? `on base ${what} reads the text in bodyStart, not the one expected: expect text base shows`
                        : `on base ${what} never came: bodyStart is what the screen shows instead. Test what it shows, make the data the step needs with given, or cannotProve; keep the step only when the PR adds it`,
                ),
                RUN_PLAN_LIMITS.reconDoubtChars,
            ),
            ...(shows?.trim() ? { shows: clipChars(args.clean(shows.replace(/\s+/g, ' ').trim()), RUN_PLAN_LIMITS.reconBodyChars) } : {}),
        };
        this.stops.set(keyOf(spec.steps.slice(0, index + 1)), stop);
        return doubted(stop);
    }
}
