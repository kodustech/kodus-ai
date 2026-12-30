import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { z } from 'zod';
import {policyReviewSchema} from '@libs/security-scan/application/policy-evidence';
import { instructionReviewSchema } from '@libs/security-scan/application/instruction-review';
import { scanFixVerdictSchema } from '@libs/security-scan/application/scan-fix-verdict';
import { chainSchema } from '@libs/security-scan/application/attack-chains';
import { cloudTriageSchema } from '@libs/security-scan/application/cloud-triage';
import { inventoryReviewSchema } from '@libs/security-scan/application/inventory-review';
import { zodToStrictWireSchema } from '@libs/llm/strict-wire-schema';
import { kodyRulesIDEGeneratorSchema } from '@libs/common/utils/prompts/kodyRules';
import { kodyMemoryResolutionSchema } from '@libs/common/utils/prompts/kodyMemoryResolution';
import { kodyRulesRecommendationSchema } from '@libs/common/utils/prompts/kodyRulesRecommendation';
import { compilerOutputSchema } from '@libs/code-review/infrastructure/agents/collaborators/kody-rules-detector.compiler';
import { kodyRuleEvidenceVerdictSchema } from '@libs/code-review/infrastructure/agents/collaborators/kody-rule-evidence';
import { decomposeOutputSchema } from '@libs/kodyRules/infrastructure/adapters/services/kody-rule-summary.service';
import {
    buildShardViolationsWireSchema,
    shardViolationsWireSchema,
} from '@libs/code-review/infrastructure/agents/collaborators/kody-rules-sharded.judge';
import { REPEAT_CHECK_SCHEMA } from '@libs/code-review/infrastructure/agents/engine/repeat-check';
import { approvalRiskOutputSchema } from '@libs/code-review/domain/approval/assess-approval-risk';
import { prRiskOutputSchema } from '@libs/code-review/domain/risk/assess-pr-risk';
import { policyEligibilityOutputSchema } from '@libs/code-review/domain/approval/assess-policy-eligibility';

// Phase 3 consumer-migration call sites — schemas defined INLINE in the
// consumer files (now exported so this governance suite can prove them
// strict-wire-safe before they 400 a BYOK-OpenAI customer).
import { LLMDecisionExtractionSchema as llmDecisionExtractionSchemaSession } from '@libs/cli-review/application/use-cases/classify-session.use-case';
import {
    severityAnalysisSchema,
    implementationCheckSchema,
} from '@libs/code-review/infrastructure/adapters/services/llmAnalysis.service';
import {
    safeguardFeatureExtractionSchema,
    safeguardVerificationSchema,
    agentTurnSchema,
} from '@libs/code-review/infrastructure/adapters/services/safeguardPipeline.service';
import {
    kodyIssuesMergeSchema,
    kodyIssuesResolveSchema,
} from '@libs/ee/codeBase/kodyIssuesAnalysis.service';

// Phase 3 call sites that reuse schemas already exported from prompt files —
// they still flow through the strict-wire path, so assert them here too.
import { CrossFileContextPlannerSchema } from '@libs/common/utils/prompts/codeReviewCrossFileContextPlanner';
import { CrossFileContextSufficiencySchema } from '@libs/common/utils/prompts/codeReviewCrossFileContextSufficiency';
import { CrossFileAnalysisSchema } from '@libs/common/utils/prompts/codeReviewCrossFileAnalysis';
import { DocumentationPlannerSchema } from '@libs/common/utils/prompts/codeReviewDocumentationPlanner';
import { validateCodeSemanticsSchema } from '@libs/common/utils/prompts/validateCodeSemantics';
import { checkSuggestionSimplicitySchema } from '@libs/common/utils/prompts/checkSuggestionSimplicity';
import { replyAddressedToKodySchema } from '@libs/common/utils/prompts/replyAddressedToKody';
import { classificationBatchSchema } from '@libs/ee/analytics-warehouse/classification/classification.prompts';
import {
    kodyRulesClassifierSchema,
    kodyRulesGeneratorSchema,
} from '@libs/common/utils/prompts/kodyRules';
// commentAnalysis migration (structured executor): its schemas now flow through
// zodToStrictWireSchema, so cover them here to prove they're OpenAI-strict-safe.
import {
    commentCategorizerSchema,
    commentIrrelevanceFilterSchema,
} from '@libs/common/utils/prompts/commentAnalysis';
import {
    kodyRulesGeneratorDuplicateFilterSchema,
    kodyRulesGeneratorQualityFilterSchema,
} from '@libs/common/utils/prompts/kodyRulesGenerator';

// OpenAI strict structured outputs impose TWO rules on every object node, and
// 400 the request if either is violated:
//   1. `required` must list EVERY key in `properties` ("'required' is required
//      to be supplied and to be an array including every key in properties").
//   2. `additionalProperties` must be `false`.
// Checked recursively because the live failures were on NESTED nodes
// (rules.items, violations.items), not just the root.
function assertStrictRequired(node: any, path = '$'): void {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
        node.forEach((n, i) => assertStrictRequired(n, `${path}[${i}]`));
        return;
    }
    if (node.type === 'object' && node.properties) {
        expect({
            path,
            required: [...(node.required ?? [])].sort(),
            additionalProperties: node.additionalProperties,
        }).toEqual({
            path,
            required: Object.keys(node.properties).sort(),
            additionalProperties: false,
        });
    }
    for (const key of Object.keys(node)) {
        assertStrictRequired(node[key], `${path}.${key}`);
    }
}

describe('zodToStrictWireSchema', () => {
    // EVERY zod schema passed to runStructuredReviewCall — not just the ones
    // that failed live. runStructuredReviewCall routes zod schemas through
    // zodToStrictWireSchema centrally, so any of these developing an
    // unaccounted-for `.optional()` (or a shape the converter can't handle,
    // which degrades to the raw zod schema and 400s OpenAI-strict) fails here
    // BEFORE it 400s a BYOK-OpenAI customer's shards.
    const realSchemas: Array<[string, z.ZodType]> = [
        ['business policies',policyReviewSchema],
        ['instruction summary', instructionReviewSchema],
        ['scan fix verdict', scanFixVerdictSchema],
        ['attack chains', chainSchema],
        ['cloud triage', cloudTriageSchema],
        ['inventory supply', inventoryReviewSchema(['supply'])],
        ['inventory infrastructure', inventoryReviewSchema(['infrastructure'])],
        ['inventory cloud', inventoryReviewSchema(['cloud'])],
        [
            'inventory supply + infrastructure',
            inventoryReviewSchema(['supply', 'infrastructure']),
        ],
        [
            'inventory supply + cloud',
            inventoryReviewSchema(['supply', 'cloud']),
        ],
        [
            'inventory infrastructure + cloud',
            inventoryReviewSchema(['infrastructure', 'cloud']),
        ],
        [
            'inventory all',
            inventoryReviewSchema(['supply', 'infrastructure', 'cloud']),
        ],
        ['approvalRiskOutputSchema', approvalRiskOutputSchema],
        ['prRiskOutputSchema', prRiskOutputSchema],
        ['policyEligibilityOutputSchema', policyEligibilityOutputSchema],
        [
            'kodyRulesIDEGeneratorSchema (guidance-file extraction)',
            kodyRulesIDEGeneratorSchema,
        ],
        ['kodyMemoryResolutionSchema', kodyMemoryResolutionSchema],
        ['compilerOutputSchema (detector compiler)', compilerOutputSchema],
        ['kodyRuleEvidenceVerdictSchema', kodyRuleEvidenceVerdictSchema],
        [
            'kodyRulesRecommendationSchema (rule recommendation)',
            kodyRulesRecommendationSchema,
        ],
        ['decomposeOutputSchema (atom decomposition)', decomposeOutputSchema],
        // Phase 3 consumer-migration schemas (inline → exported).
        [
            'LLMDecisionExtractionSchema (cli session classifier)',
            llmDecisionExtractionSchemaSession,
        ],
        ['severityAnalysisSchema (llmAnalysis)', severityAnalysisSchema],
        ['implementationCheckSchema (llmAnalysis)', implementationCheckSchema],
        [
            'safeguardFeatureExtractionSchema (safeguard features)',
            safeguardFeatureExtractionSchema,
        ],
        [
            'safeguardVerificationSchema (safeguard verdict)',
            safeguardVerificationSchema,
        ],
        ['agentTurnSchema (safeguard agent turn)', agentTurnSchema],
        ['kodyIssuesMergeSchema (kody issues merge)', kodyIssuesMergeSchema],
        [
            'kodyIssuesResolveSchema (kody issues resolve)',
            kodyIssuesResolveSchema,
        ],
        // commentAnalysis migration → its schemas now flow through strict-wire.
        [
            'commentCategorizerSchema (comment categorizer)',
            commentCategorizerSchema,
        ],
        [
            'commentIrrelevanceFilterSchema (irrelevance filter)',
            commentIrrelevanceFilterSchema,
        ],
        [
            'kodyRulesGeneratorDuplicateFilterSchema (rule dedup filter)',
            kodyRulesGeneratorDuplicateFilterSchema,
        ],
        [
            'kodyRulesGeneratorQualityFilterSchema (rule quality filter)',
            kodyRulesGeneratorQualityFilterSchema,
        ],
        // Phase 3 call sites reusing prompt-file schemas.
        [
            'CrossFileContextPlannerSchema (cross-file planner)',
            CrossFileContextPlannerSchema,
        ],
        [
            'CrossFileContextSufficiencySchema (cross-file sufficiency)',
            CrossFileContextSufficiencySchema,
        ],
        [
            'CrossFileAnalysisSchema (cross-file analysis)',
            CrossFileAnalysisSchema,
        ],
        [
            'DocumentationPlannerSchema (documentation planner)',
            DocumentationPlannerSchema,
        ],
        [
            'validateCodeSemanticsSchema (semantic validator)',
            validateCodeSemanticsSchema,
        ],
        [
            'checkSuggestionSimplicitySchema (simplicity check)',
            checkSuggestionSimplicitySchema,
        ],
        [
            'replyAddressedToKodySchema (unmentioned reply router)',
            replyAddressedToKodySchema,
        ],
        [
            'classificationBatchSchema (pr classifier)',
            classificationBatchSchema,
        ],
        [
            'kodyRulesClassifierSchema (rules classifier)',
            kodyRulesClassifierSchema,
        ],
        [
            'kodyRulesGeneratorSchema (rules generator)',
            kodyRulesGeneratorSchema,
        ],
    ];

    it.each(realSchemas)(
        '%s → wire schema is OpenAI-strict compatible',
        (_name, schema) => {
            const wire = (zodToStrictWireSchema(schema) as any).jsonSchema;
            assertStrictRequired(wire);
        },
    );

    it('previously-optional fields become nullable on the wire', () => {
        const wire = (zodToStrictWireSchema(compilerOutputSchema) as any)
            .jsonSchema;
        // pattern was .optional() — must now be required AND accept null
        expect(wire.required).toContain('pattern');
        expect(JSON.stringify(wire.properties.pattern)).toContain('"null"');
        // mechanical was already required — left untouched
        expect(JSON.stringify(wire.properties.mechanical)).not.toContain(
            '"null"',
        );
    });

    it('validate(): strict-provider null fills round-trip to absent', () => {
        const result = (
            zodToStrictWireSchema(compilerOutputSchema) as any
        ).validate({
            mechanical: false,
            pattern: null,
            flags: null,
            reason: null,
        });
        expect(result.success).toBe(true);
        expect(result.value.pattern).toBeUndefined();
        expect(result.value.mechanical).toBe(false);
    });

    it('validate(): lenient providers that omit optional keys still parse', () => {
        const result = (
            zodToStrictWireSchema(kodyRulesIDEGeneratorSchema) as any
        ).validate({
            rules: [
                {
                    title: 't',
                    rule: 'r',
                    path: '**/*.rb',
                    sourcePath: 'CLAUDE.md',
                    severity: 'high',
                    examples: [{ snippet: 's', isCorrect: true }],
                },
            ],
        });
        expect(result.success).toBe(true);
        expect(result.value.rules).toHaveLength(1);
    });

    it('validate(): a literal __proto__ key in LLM output cannot touch prototypes', () => {
        const schema = z.object({ a: z.string().optional() });
        const payload = JSON.parse('{"a":"x","__proto__":{"polluted":true}}');
        const result = (zodToStrictWireSchema(schema) as any).validate(payload);
        expect(result.success).toBe(true);
        expect(({} as any).polluted).toBeUndefined();
        expect((result.value as any).polluted).toBeUndefined();
    });

    it('validate(): real type errors still fail parse', () => {
        const result = (
            zodToStrictWireSchema(compilerOutputSchema) as any
        ).validate({ mechanical: 'yes' });
        expect(result.success).toBe(false);
    });

    // zod >= 4.5 compacts bare-type unions into a `type` array. The wire the
    // review pipeline was measured with spelled them as `anyOf`; a dependency
    // bump alone must not change what strict decoders compile.
    const hasTypeArray = (node: unknown): boolean =>
        !!node &&
        typeof node === 'object' &&
        (Array.isArray((node as any).type) ||
            Object.values(node as object).some(hasTypeArray));

    it.each(realSchemas)(
        '%s → wire schema spells unions as anyOf, never a type array',
        (_name, schema) => {
            const wire = (zodToStrictWireSchema(schema) as any).jsonSchema;
            expect(hasTypeArray(wire)).toBe(false);
        },
    );

    it('nullable and bare-type unions come out exactly as zod 4.4 emitted them', () => {
        const wire = (
            zodToStrictWireSchema(
                z.object({
                    a: z.string().nullable().describe('d'),
                    b: z.union([z.string(), z.number()]),
                    c: z.union([z.string(), z.number(), z.null()]),
                    d: z.number().int().nullable(),
                }),
            ) as any
        ).jsonSchema;

        // Serialized, so key order is pinned too (it is what goes on the wire).
        expect(JSON.stringify(wire.properties.a)).toBe(
            '{"anyOf":[{"type":"string"},{"type":"null"}],"description":"d"}',
        );
        expect(wire.properties.b).toEqual({
            anyOf: [{ type: 'string' }, { type: 'number' }],
        });
        expect(wire.properties.c).toEqual({
            anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'null' }],
        });
        expect(wire.properties.d.anyOf[1]).toEqual({ type: 'null' });
        expect(wire.required).toEqual(['a', 'b', 'c', 'd']);
    });
});

/**
 * runStructuredReviewCall contract (issue #1452 matrix-gaps item 4).
 *
 * Two gaps the per-schema tests above don't close:
 *
 *  1. runStructuredReviewCall passes AI-SDK `Schema` objects through
 *     UNTOUCHED (it only runs zod schemas through zodToStrictWireSchema).
 *     A pre-built wire Schema with a non-`required` key therefore has NO net
 *     and 400s OpenAI-strict exactly like the original bug. Assert every
 *     pass-through wire schema is born strict-required.
 *
 *  2. The per-schema list is hand-maintained; a NEW call site with a new
 *     schema silently escapes coverage. A source scan asserts every
 *     runStructuredReviewCall call site lives in a known file whose schema is
 *     registered above — a new call site fails CI until it's added here.
 */
describe('runStructuredReviewCall — strict-wire contract across ALL call sites', () => {
    // AI-SDK Schema objects passed directly to runStructuredReviewCall (they
    // bypass zodToStrictWireSchema). MUST already be OpenAI-strict compatible.
    const passThroughWireSchemas: Array<[string, any]> = [
        [
            'shardViolationsWireSchema (sharded kody-rules judge)',
            shardViolationsWireSchema,
        ],
        [
            'shardViolationsWireSchema (detector-only shard)',
            buildShardViolationsWireSchema(undefined, false),
        ],
        [
            'REPEAT_CHECK_SCHEMA (repeat check, via jsonSchema())',
            { jsonSchema: REPEAT_CHECK_SCHEMA },
        ],
    ];

    it.each(passThroughWireSchemas)(
        'pass-through wire schema %s is born OpenAI-strict (every key required)',
        (_name, schema) => {
            assertStrictRequired((schema as any).jsonSchema);
        },
    );

    // The files that call runStructuredReviewCall today, each with the schema
    // covered above. Keep this in lockstep with the schema lists — the scan
    // below fails if a call site appears in a file that isn't listed here.
    const REGISTERED_CALL_SITE_FILES = new Set<string>([
        'libs/security-scan/application/instruction-review.ts', // instructionReviewSchema
        'libs/security-scan/application/scan-fix-review.ts', // scanFixVerdictSchema
        'libs/security-scan/application/attack-chains.ts', // chainSchema
        'libs/security-scan/application/cloud-triage.ts', // cloudTriageSchema
        'libs/security-scan/application/inventory-review.ts', // inventoryReviewSchema
        'libs/code-review/domain/risk/assess-change-risk.ts', // approvalRiskOutputSchema (shared evaluator)
        'libs/code-review/domain/approval/assess-policy-eligibility.ts', // policyEligibilityOutputSchema
        'libs/ee/kodyRules/service/kody-rule-detector-compiler.service.ts', // compilerOutputSchema
        'libs/ee/kodyRules/service/kodyRules.service.ts', // kodyRulesRecommendationSchema, kodyMemoryResolutionSchema
        'libs/code-review/infrastructure/agents/providers/kody-rules-agent.provider.ts', // shardViolationsWireSchema
        'libs/code-review/infrastructure/agents/collaborators/kody-rule-evidence.ts', // kodyRuleEvidenceVerdictSchema
        'libs/kodyRules/infrastructure/adapters/services/kodyRulesSync.service.ts', // kodyRulesIDEGeneratorSchema
        'libs/kodyRules/infrastructure/adapters/services/kody-rule-summary.service.ts', // decomposeOutputSchema (+ compilerOutputSchema, already covered)
        // Phase 3 consumer migrations.
        'libs/cli-review/application/use-cases/classify-session.use-case.ts', // LLMDecisionExtractionSchema
        'libs/code-review/infrastructure/adapters/services/commentManager.service.ts', // prSummaryOutputSchema (inline)
        'libs/code-review/infrastructure/adapters/services/commentAnalysis.service.ts', // commentCategorizerSchema, commentIrrelevanceFilterSchema, kodyRulesGenerator{,DuplicateFilter,QualityFilter}Schema
        'libs/code-review/infrastructure/adapters/services/documentation-llm-planner.service.ts', // DocumentationPlannerSchema
        'libs/code-review/infrastructure/adapters/services/llmAnalysis.service.ts', // severityAnalysisSchema, implementationCheckSchema
        'libs/code-review/infrastructure/adapters/services/safeguardPipeline.service.ts', // safeguardFeatureExtractionSchema, safeguardVerificationSchema, agentTurnSchema
        'libs/code-review/infrastructure/adapters/services/suggestionLLMValidator.service.ts', // validateCodeSemanticsSchema, checkSuggestionSimplicitySchema
        'libs/ee/analytics-warehouse/classification/pull-request-classifier.service.ts', // classificationBatchSchema
        'libs/ee/codeBase/kodyIssuesAnalysis.service.ts', // kodyIssuesMergeSchema, kodyIssuesResolveSchema
        'libs/platform/application/use-cases/codeManagement/implicit-reply.ts', // replyAddressedToKodySchema
        // Phase 3b: withStructuredOutputFallback → LLM.run migrations.
        'libs/code-review/infrastructure/agents/core/finder.agent.ts', // RECOVERY_SCHEMA (zod)
        'libs/code-review/infrastructure/agents/engine/finding-dedup.ts', // DEDUP_SCHEMA, DEDUP_TIEBREAK_SCHEMA via jsonSchema() — AI-SDK Schema, passes through untouched (exempt from strict-wire conversion)
        'libs/code-review/infrastructure/agents/engine/repeat-check.ts', // REPEAT_CHECK_SCHEMA via jsonSchema(), pass-through, born strict (#2097)
        // Second-doors → LLM.run migration.
        'libs/cli-review/infrastructure/services/public-pr-grouping.service.ts', // GroupingSchema — all-required zod (no `.optional()`), so strict-wire conversion is a no-op; public-demo path on a fixed Gemini default, never OpenAI-strict.
        // Enrichment (#1821), inline zod schema.
        'libs/code-review/infrastructure/agents/engine/enrich-content.ts', // RESULT_ZOD — all-required
        // Kody Runtime's BYOK model turn: LLM.run in LOOP mode with tools and no
        // structured schema; the scan matches the word in its comments.
        'libs/runtime/api/infrastructure/byok-model-turn.provider.ts',
    ]);

    it('every runStructuredReviewCall call site is registered (schema is under test)', () => {
        const root = process.cwd();
        const callers: string[] = [];

        const walk = (dir: string): void => {
            for (const entry of readdirSync(dir, { withFileTypes: true })) {
                const abs = join(dir, entry.name);
                if (entry.isDirectory()) {
                    if (
                        entry.name === 'node_modules' ||
                        entry.name === 'dist' ||
                        // Test SUPPORT, not a production call site. `.spec.ts`
                        // is already excluded below; a harness that lives beside
                        // the specs is the same thing without the suffix. The
                        // BYOK wire harness drives `LLM.run` in LOOP mode and
                        // never passes a schema — it only mentions the word in a
                        // comment explaining why — so the heuristic below reads
                        // it as a structured call site and demands registration
                        // for a schema that does not exist.
                        entry.name === 'testing' ||
                        entry.name === '__fixtures__'
                    ) {
                        continue;
                    }
                    walk(abs);
                } else if (
                    entry.name.endsWith('.ts') &&
                    !entry.name.endsWith('.spec.ts') &&
                    // The forwarders are not schema sites: `structured-review-call.ts`
                    // defines the executor; `llm.ts` (Llm.call) dispatches to it and
                    // forwards whatever schema the real caller passed.
                    entry.name !== 'structured-review-call.ts' &&
                    entry.name !== 'llm.ts'
                ) {
                    const src = readFileSync(abs, 'utf8');
                    // A structured call site reaches the strict-wire path either
                    // directly (runStructuredReviewCall) or through the unified
                    // `LLM.run({ schema })`. A text-only `Llm.call` (no schema)
                    // never touches strict-wire, so it must NOT be flagged.
                    const isStructuredCallSite =
                        src.includes('runStructuredReviewCall(') ||
                        (src.includes('LLM.run(') && /\bschema\b/.test(src));
                    if (isStructuredCallSite) {
                        callers.push(abs.slice(root.length + 1));
                    }
                }
            }
        };
        walk(join(root, 'libs'));

        const unregistered = callers
            .filter((f) => !REGISTERED_CALL_SITE_FILES.has(f))
            .sort();

        // A new call site means a new schema flowing to the strict-wire path.
        // Register its file above AND add its schema to realSchemas /
        // passThroughWireSchemas so this contract covers it.
        expect({ unregisteredCallSites: unregistered }).toEqual({
            unregisteredCallSites: [],
        });

        // Sanity: the scan actually found the known call sites (guards against
        // the walk silently matching nothing and passing vacuously).
        expect(callers.length).toBeGreaterThanOrEqual(
            REGISTERED_CALL_SITE_FILES.size,
        );
    });
});
