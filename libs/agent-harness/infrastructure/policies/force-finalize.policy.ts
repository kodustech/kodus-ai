/**
 * agent-harness — ForceFinalizePolicy.
 *
 * Ports the legacy loop's "force-text" mechanism into a clean policy: in the
 * last few steps before maxSteps, restrict the active tools to ONLY the done
 * tool, so the model is compelled to submit its result instead of investigating
 * until it runs out of steps with nothing submitted — which would throw away all
 * of its work (0 findings). This is correctness, not extra recall.
 *
 * It is the first real consumer of the `activeTools` seam (previously dormant).
 * Unit-testable with zero LLM: feed a StepView, assert the directive.
 */
import type {
    AgentPolicy,
    StepDirectives,
    StepView,
} from '../../domain/contracts/policy.contract';

export interface ForceFinalizePolicyOptions {
    /** The finalize/submit tool the agent must call to produce its result. */
    readonly doneToolName: string;
    /** Force within this many steps of maxSteps. Default 2 (mirrors legacy). */
    readonly withinLastSteps?: number;
    /** The model rejects a tool list that changes mid-run (append-only
     *  history, see AgentSpec): keep every tool and say where the run stands
     *  instead. A short run (under 6 steps, which BudgetPolicy leaves
     *  silent) hears it from the first step. */
    readonly keepTools?: boolean;
}

export class ForceFinalizePolicy implements AgentPolicy {
    readonly name = 'force-finalize';

    constructor(private readonly opts: ForceFinalizePolicyOptions) {}

    prepareStep(view: StepView): StepDirectives {
        const within = this.opts.withinLastSteps ?? 2;
        if (this.opts.keepTools) return this.stepNote(view, within);
        if (view.stepNumber < view.maxSteps - within) {
            return {};
        }
        // Only the done tool is active → the model can do nothing but finalize.
        return {
            activeTools: [this.opts.doneToolName],
            injectNote: {
                role: 'user',
                content: `You are at the final step. Call ${this.opts.doneToolName} now with the findings you have — do not investigate further.`,
            },
            emit: [
                {
                    kind: 'force-finalize',
                    detail: {
                        stepNumber: view.stepNumber,
                        maxSteps: view.maxSteps,
                    },
                },
            ],
        };
    }

    private stepNote(view: StepView, within: number): StepDirectives {
        const step = view.stepNumber + 1;
        const last = view.maxSteps;
        const shortRun = last < 6;
        if (!shortRun && view.stepNumber < last - within) return {};
        const done = this.opts.doneToolName;
        // Says the reply must be the tool call: without the tool gate, a model
        // told "on step N" tends to end the run early with a text summary.
        const only = `Only findings sent through ${done} count; a text reply ends the run with none.`;
        const content =
            step >= last
                ? `You are on step ${last} of ${last}. Call ${done} now with the findings you have. ${only}`
                : step === last - 1
                  ? `You are on step ${step} of ${last}. Call ${done} with your findings on this step or the next. ${only}`
                  : `You are on step ${step} of ${last}. Call ${done} with your findings by step ${last}. ${only}`;
        return {
            injectNote: { role: 'user', content },
            emit: [
                {
                    kind: 'force-finalize',
                    detail: {
                        stepNumber: view.stepNumber,
                        maxSteps: view.maxSteps,
                        keepTools: true,
                    },
                },
            ],
        };
    }
}
