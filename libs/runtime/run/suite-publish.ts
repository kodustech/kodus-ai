import { z } from 'zod';

import { WorkflowType } from '@libs/core/workflow/domain/enums/workflow-type.enum';
import { ANNOTATION_MESSAGE_MAX, ANNOTATION_TITLE_MAX, ANNOTATIONS_MAX, DIAGNOSIS_CODE_MAX, DIAGNOSIS_DETAIL_MAX, FULL_REASONS, NOT_RUN_CAUSES, SUITE_NEUTRAL_REASONS, SUITE_REPORT_STATES, SUITE_UNAVAILABLE_REASONS, type SuiteReport } from '@libs/runtime/suite';

import { CHECK_CONCLUSIONS } from '@libs/runtime/contracts/enums';

import { RUNTIME_PUBLISH_ROUTING_KEY, runtimeEnvelope } from './run-messages';

// What the Runtime asks the product to publish of an e2e suite run (docs/runtime/e2e-suites.md section 10.1): the suite's own
// check, `Kody Runtime e2e`, with a structured report. It travels the Runtime's publish queue under its own event name; the
// product renders the report and names the target from its own record (`targetId`: the Run's id in Run mode, the suite run's
// in CI mode), never from the message. Like the Run's publication, no sentence of the Runtime's own reaches the PR.

export const SUITE_PUBLISH_EVENT = 'runtime.suite.publish_requested';

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const count = z.number().int().min(0).max(1_000_000);

export const SuiteReportSchema = z.strictObject({
    state: z.enum(SUITE_REPORT_STATES),
    mode: z.enum(['run', 'ci']),
    mainSha: sha,
    prSha: sha.optional(),
    baseline: z.strictObject({ sha }).optional(),
    baseDrift: count.optional(),
    selection: z.strictObject({ mode: z.enum(['full', 'selected', 'none']), reason: z.enum(FULL_REASONS).optional(), selected: count.optional(), total: count, reachUnknown: z.enum(FULL_REASONS).optional(), by: z.literal('pr_selection').optional(), always: z.string().max(256).optional(), areas: z.array(z.string().max(256)).max(500).optional() }),
    totals: z.strictObject({ passed: count, failed: count, skipped: count, notRun: count }),
    classes: z.strictObject({ regression: count, preExisting: count, flaky: count, unclassified: count, infra: count }),
    durationMs: z.number().int().min(0).optional(),
    annotations: z
        .array(
            z.strictObject({
                path: z.string().min(1).max(512),
                line: z.number().int().min(1).max(10_000_000),
                level: z.enum(['failure', 'warning']),
                title: z.string().max(ANNOTATION_TITLE_MAX),
                message: z.string().max(ANNOTATION_MESSAGE_MAX),
            }),
        )
        .max(ANNOTATIONS_MAX),
    quarantineDecisions: z.array(z.strictObject({
        spec: z.string(),
        version: z.number().int().nonnegative(),
        reason: z.string().nullable(),
        executed: z.boolean(),
        suppressedTitles: z.array(z.string()),
        newTitles: z.array(z.string()),
        suppressed: z.array(z.strictObject({
            title: z.string(),
            signature: z.string(),
        })).optional(),
    })).optional(),
    annotationsOmitted: count,
    unavailable: z.enum(SUITE_UNAVAILABLE_REASONS).optional(),
    neutralReason: z.enum(SUITE_NEUTRAL_REASONS).optional(),
    infraFailures: z.strictObject({ count: count, specs: z.array(z.string().min(1).max(512)).max(5), errorSignature: z.string().max(400).optional() }).optional(),
    notRun: z.strictObject({ count, cause: z.enum(NOT_RUN_CAUSES).optional() }).optional(),
    /** Why specs did not run, when some did not (SuiteDiagnosis, set by the suite engine). */
    diagnosis: z
        .strictObject({
            specsTotal: count,
            specsRan: count,
            shardCapMs: z.number().int().min(0).optional(),
            noHost: z.strictObject({ code: z.string().min(1).max(DIAGNOSIS_CODE_MAX), detail: z.string().max(DIAGNOSIS_DETAIL_MAX) }).optional(),
            hostWaitMs: z.number().int().min(0),
        })
        .optional(),
    /** The suite block came from the recipe the environment booted, not one committed in the repository (RuntimeSuiteRequested.suiteSource). */
    source: z.literal('environment').optional(),
    requestedAt: z.iso.datetime(),
});

// Every field the report builder can emit is one the schema knows: a field added to SuiteReport alone fails the build here,
// instead of every final publish of a run that carries it (dev 2026-11-30: `notRun` was added to the report and not to this
// schema, the strict parse threw on each publish, and the retries held the Run's join until its 45 minutes ran out).
type FieldsTheSchemaLacks = Exclude<keyof SuiteReport, keyof z.infer<typeof SuiteReportSchema>>;
const everyReportFieldIsInTheSchema: [FieldsTheSchemaLacks] extends [never] ? true : FieldsTheSchemaLacks = true;
void everyReportFieldIsInTheSchema;

export const RuntimeSuitePublishRequestedSchema = z
    .strictObject({
        suiteRunId: z.uuid(),
        /** The id the product stored the publish target under. */
        targetId: z.string().min(1).max(128),
        attempt: z.number().int().min(1),
        /** `suitePublishKey`. */
        key: z.string().min(1).max(256),
        correlationId: z.string().min(1).max(128),
        check: z.strictObject({ status: z.enum(['queued', 'in_progress', 'completed']), conclusion: z.enum(CHECK_CONCLUSIONS).optional() }),
        report: SuiteReportSchema,
    })
    .refine((m) => (m.check.status === 'completed') === (m.check.conclusion !== undefined), { message: 'a completed check names its conclusion, an open one none', path: ['check'] });
export type RuntimeSuitePublishRequested = z.infer<typeof RuntimeSuitePublishRequestedSchema>;

/** `<suiteRunId>:suite:check` for the verdict, `<suiteRunId>:suite:check:running` for the check while the suite runs. */
export const suitePublishKey = (suiteRunId: string, phase: 'running' | 'final') => (phase === 'final' ? `${suiteRunId}:suite:check` : `${suiteRunId}:suite:check:running`);

/** The broker envelope and routing key of a suite publication: the Runtime's publish route, under the suite's event name. */
export function suitePublishEnvelope(msg: RuntimeSuitePublishRequested) {
    return {
        routingKey: RUNTIME_PUBLISH_ROUTING_KEY,
        envelope: runtimeEnvelope(SUITE_PUBLISH_EVENT, { ...msg, workflowType: WorkflowType.RUNTIME_PUBLISH }, msg.key),
    };
}
