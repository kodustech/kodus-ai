import type { AgentSpec } from '@libs/agent-harness/domain/contracts/agent.contract';
import type { RunState } from '@libs/agent-harness/domain/contracts/run-state.contract';
import { finalText } from '@libs/agent-harness/domain/run-state.util';
import { AiSdkAgentRunner } from '@libs/agent-harness/infrastructure/ai-sdk/ai-sdk-agent-runner';
import { InMemoryToolRegistry } from '@libs/agent-harness/infrastructure/tools/in-memory-tool-registry';
import { createLogger } from '@libs/core/log/logger';
import { createAgentRunContext } from '@libs/llm/agent-run-context';
import type { NormalizedModel } from '@libs/llm/byok-config';

import type { Task } from '../business-validation.types';
import { buildBusinessRulesAnalysisPrompt } from './analysis-prompt.builder';
import {
    applyBusinessRulesVerdict,
    BusinessRulesVerifier,
    shouldVerifyValidationResult,
} from './business-rules-verifier';
import { parseBusinessRulesValidationResult } from './validation-result.parser';
import type { TaskQuality, ValidationResult } from './validation.types';
import {
    deriveStatus,
    readValidationArtifact,
    submitValidationTool,
    VALIDATION_RESULT_TOOL,
} from './validation-verdict';

const DEFAULT_LANGUAGE = 'en-US';
const PARSER_FALLBACK_FRAGMENT = 'error parsing validation result';
import { analyzerRequestedTokens } from './model-window';
/** Verify passes per validation; requirements past this keep the analyzer's state. */
const MAX_VERIFIED_CLAIMS = 8;

/** The analyzer used its whole time limit (#2747). */
export class AnalyzerTimeoutError extends Error {
    constructor(readonly timeoutMs: number) {
        super(`Timeout after ${timeoutMs}ms in business-rules analyzer`);
        this.name = 'AnalyzerTimeoutError';
    }
}

export interface JudgePolicy {
    analyzerTimeoutMs: number;
    analyzerMaxIterations: number;
    verifyAnalyzerResult?: boolean;
}

export interface JudgeInput {
    /** SKILL.md and its references, plus the team's custom instructions. */
    instructions: string;
    task: Task;
    taskText: string;
    taskQuality: TaskQuality;
    diff: string;
    /** Changed files left out of `diff` because it was over budget. */
    unseenFiles?: string[];
    pullRequestBody?: string;
    userLanguage: string;
    /** What the team asked Kody to follow when it judges (settings page). */
    teamGuidance?: string;
}

export interface JudgeTelemetry {
    organizationId?: string;
    teamId?: string;
    pullRequestId?: number;
    repositoryId?: string;
    /** The validation's stop signal: every run of this judge ends with it. */
    signal?: AbortSignal;
}

type Message = { role: 'system' | 'user'; content: string };

export type ModelErrorReporter = (input: {
    organizationId?: string;
    provider: string;
    errorMessage: string;
}) => void;

/**
 * Compares the code with the task and returns a structured verdict. Runs on
 * the agent harness: the analyzer submits its result through a result tool,
 * an optional verifier refutes over-flagged gaps, and a formatter rewrites
 * user-facing text in the team's language.
 */
export class IntentJudge {
    private readonly logger = createLogger(IntentJudge.name);

    constructor(
        private readonly model: NormalizedModel | undefined,
        private readonly policy: JudgePolicy,
        private readonly telemetry: JudgeTelemetry,
        private readonly onModelError?: ModelErrorReporter,
    ) {}

    /** The model this judge runs on, for helpers that run on the same one. */
    get modelSlot(): NormalizedModel | undefined {
        return this.model;
    }

    async judge(input: JudgeInput): Promise<ValidationResult> {
        const prompt = buildBusinessRulesAnalysisPrompt(input);
        const result = await this.analyzeWithRetries(
            input.instructions,
            prompt,
        );
        const verified = await this.maybeVerify(result, input);
        return {
            ...verified,
            mode:
                verified.mode ??
                (verified.needsMoreInfo
                    ? 'limitation_response'
                    : 'full_analysis'),
            reason:
                verified.reason ??
                (verified.needsMoreInfo ? undefined : 'analysis_ready'),
            taskContextStatus: verified.taskContextStatus ?? 'usable',
            prDiffStatus: verified.prDiffStatus ?? 'usable',
            confidence:
                verified.confidence ??
                (verified.needsMoreInfo ? 'low' : 'medium'),
        };
    }

    /** `message` in the team's language; English is returned as is. */
    async translate(message: string, userLanguage: string): Promise<string> {
        if (
            !message.trim() ||
            userLanguage.trim().toLowerCase() === DEFAULT_LANGUAGE.toLowerCase()
        ) {
            return message;
        }
        try {
            const { content } = await this.complete(
                [
                    {
                        role: 'system',
                        content:
                            'Rewrite the provided markdown for the end user in the requested USER LANGUAGE. Preserve markdown structure, tables, HTML tags, code spans, links, @mentions and bullet lists. Keep the uppercase state labels (MET, PARTIAL, MISSING, CHECK MANUALLY, NOT IN TASK, ACCEPTED) as they are. Preserve quoted requirement text exactly when it is explicitly quoted from task context. Do not add new information. Answer with the rewritten markdown only.',
                    },
                    {
                        role: 'user',
                        content: `USER LANGUAGE: ${userLanguage}\n\nMESSAGE:\n${message}`,
                    },
                ],
                // Room for the whole message: a requirement table runs long.
                {
                    maxTokens: Math.min(
                        8000,
                        Math.max(1200, Math.ceil(message.length / 2)),
                    ),
                },
                'businessRulesUserFacingFormatter',
            );
            return content.trim() ? content.trim() : message;
        } catch (error) {
            this.logger.warn({
                message:
                    'Business validation could not translate a message; sent it untranslated',
                context: IntentJudge.name,
                error,
                metadata: { organizationId: this.telemetry.organizationId },
            });
            return message;
        }
    }

    private async analyzeWithRetries(
        instructions: string,
        prompt: string,
    ): Promise<ValidationResult> {
        const attempts = Math.max(1, this.policy.analyzerMaxIterations);
        let lastError: unknown;
        let timedOut = false;
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
            const startedAt = Date.now();
            try {
                const result = await this.withTimeout(
                    this.complete(
                        [
                            { role: 'system', content: instructions },
                            { role: 'user', content: prompt },
                        ],
                        {
                            maxTokens: analyzerRequestedTokens(this.model),
                            submitResultTool: true,
                            // The limit must stop the model call, not only the
                            // wait: an abandoned call kept running (and billing)
                            // to the 30-minute agent ceiling.
                            timeoutMs: this.policy.analyzerTimeoutMs,
                        },
                        'businessRulesAnalyzer',
                    ),
                    this.policy.analyzerTimeoutMs,
                );
                // The result tool is the contract; text is the fallback for a
                // model that answered without calling it, or whose call
                // carried nothing usable while its text held the verdict.
                const parsed = parseAnalyzerAnswer(result);
                if (!isParserFallback(parsed) || attempt === attempts) {
                    return parsed;
                }
            } catch (error) {
                lastError = error;
                // The model used the whole limit: our timer fired, or the
                // call's own abort at the same deadline got there first. A
                // validation stopped from outside (the stage's limit) is not
                // the model's fault.
                timedOut =
                    !this.telemetry.signal?.aborted &&
                    (error instanceof AnalyzerTimeoutError ||
                        Date.now() - startedAt >=
                            this.policy.analyzerTimeoutMs);
            }
        }
        if (timedOut) {
            return {
                needsMoreInfo: true,
                mode: 'limitation_response',
                reason: 'analyzer_timeout',
                confidence: 'low',
                missingInfo: `Analyzer timed out after ${this.policy.analyzerTimeoutMs}ms`,
                summary: `⏱️ **The model didn't answer in time**\n\nIt had ${Math.round(this.policy.analyzerTimeoutMs / 1000)} seconds.`,
            };
        }
        return {
            needsMoreInfo: true,
            mode: 'limitation_response',
            reason: 'analyzer_failure',
            confidence: 'low',
            missingInfo:
                lastError instanceof Error
                    ? `Analyzer execution failed: ${lastError.message}`
                    : 'Analyzer execution failed.',
            summary:
                '❌ **Error processing validation**\n\nAn error occurred while processing the system response. Please try again.',
        };
    }

    /**
     * Independent verify pass (doer≠checker): an LLM verifier refutes the
     * analyzer's claimed violation; a refuted claim is dropped. Opt-in through
     * SKILL.md and fail-open: an error keeps the analyzer's result.
     */
    private async maybeVerify(
        result: ValidationResult,
        input: JudgeInput,
    ): Promise<ValidationResult> {
        if (!shouldVerifyValidationResult(result, this.policy)) {
            return result;
        }
        try {
            const verifier = new BusinessRulesVerifier(this.runner(), {
                modelId: 'resolved',
                agentName: 'BusinessRulesValidation',
                phase: 'businessRulesVerify',
                runName: 'businessRulesVerify',
                spanName: 'BusinessRulesValidation::businessRulesVerify',
                diff: input.diff,
                taskContext: input.taskText,
                userLanguage: input.userLanguage,
                telemetryMetadata: {
                    organizationId: this.telemetry.organizationId,
                    teamId: this.telemetry.teamId,
                    provider: this.model?.provider,
                },
            });
            const verifyOne = async (claim: ValidationResult) => {
                const { ctx, cleanup } = createAgentRunContext({
                    parentSignal: this.telemetry.signal,
                    runId: 'business-rules:verify',
                    timeoutMs: this.policy.analyzerTimeoutMs,
                });
                try {
                    return await verifier.verify(claim, ctx);
                } finally {
                    cleanup();
                }
            };
            if (!result.requirements) {
                return applyBusinessRulesVerdict(
                    result,
                    await verifyOne(result),
                );
            }
            // One claim per requirement: a refuted gap becomes MET, the rest stand.
            const requirements = await Promise.all(
                result.requirements.map(async (requirement, index) => {
                    if (
                        index >= MAX_VERIFIED_CLAIMS ||
                        (requirement.state !== 'missing' &&
                            requirement.state !== 'partial')
                    ) {
                        return requirement;
                    }
                    const verdict = await verifyOne({
                        ...result,
                        summary: [
                            `Requirement: "${requirement.requirement}"`,
                            `Claimed: ${requirement.state}`,
                            requirement.note
                                ? `Analyzer note: ${requirement.note}`
                                : '',
                        ]
                            .filter(Boolean)
                            .join('\n'),
                    }).catch(
                        () =>
                            ({ keep: true }) as {
                                keep: boolean;
                                rationale?: string;
                            },
                    );
                    return verdict.keep
                        ? requirement
                        : {
                              ...requirement,
                              state: 'met' as const,
                              note:
                                  verdict.rationale?.trim() || requirement.note,
                              action: undefined,
                          };
                }),
            );
            return {
                ...result,
                requirements,
                ...deriveStatus({ ...result, requirements }),
            };
        } catch (error) {
            this.logger.warn({
                message: `business-rules verify pass failed; keeping analyzer result: ${
                    error instanceof Error ? error.message : String(error)
                }`,
                context: IntentJudge.name,
                metadata: this.telemetry,
            });
            return result;
        }
    }

    private runner(): AiSdkAgentRunner {
        return new AiSdkAgentRunner(this.model, {
            organizationId: this.telemetry.organizationId,
            provider: this.model?.provider,
            reporter: this.onModelError,
        });
    }

    /** One completion on the harness: no tools, or just the result tool. */
    private async complete(
        messages: Message[],
        options: {
            maxTokens?: number;
            submitResultTool?: boolean;
            /** Aborts the model call; defaults to the agent ceiling. */
            timeoutMs?: number;
        },
        phase: string,
    ): Promise<{ content: string; structured?: unknown }> {
        const system = messages.find((m) => m.role === 'system')?.content;
        const user = messages.filter((m) => m.role !== 'system');
        const spec: AgentSpec = {
            id: 'business-rules-analyzer',
            agentName: 'BusinessRulesValidation',
            phase,
            runName: phase,
            spanName: `BusinessRulesValidation::${phase}`,
            systemPrompt: system ?? '',
            tools: new InMemoryToolRegistry(
                options.submitResultTool ? [submitValidationTool] : [],
            ),
            ...(options.submitResultTool
                ? { resultToolName: VALIDATION_RESULT_TOOL }
                : {}),
            policies: [],
            maxSteps: 1,
            ...(options.maxTokens
                ? { maxOutputTokens: options.maxTokens }
                : {}),
        };
        const last = user[user.length - 1];
        const seedMessages = user
            .slice(0, -1)
            .map((m) => ({ role: 'user' as const, content: m.content }));

        const { ctx, cleanup } = createAgentRunContext({
            parentSignal: this.telemetry.signal,
            timeoutMs: options.timeoutMs,
            runId: `business-rules:${phase}`,
        });
        try {
            const state = await this.runner().run(
                spec,
                {
                    prompt: last?.content ?? '',
                    ...(seedMessages.length ? { seedMessages } : {}),
                    telemetryMetadata: {
                        ...this.telemetry,
                        provider: this.model?.provider,
                    },
                },
                ctx,
            );
            const structured = options.submitResultTool
                ? readValidationArtifact(state)
                : undefined;
            // The runner returns a failed call as a state; read as text it is
            // an empty answer and would pass for a parse error. A run that
            // already submitted its verdict keeps it.
            if (state.status === 'error' && structured === undefined) {
                throw new Error(providerFailure(state));
            }
            return { content: finalText(state), structured };
        } finally {
            cleanup();
        }
    }

    private async withTimeout<T>(
        promise: Promise<T>,
        timeoutMs: number,
    ): Promise<T> {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                reject(new AnalyzerTimeoutError(timeoutMs));
            }, timeoutMs);
        });
        try {
            return await Promise.race([promise, timeout]);
        } finally {
            clearTimeout(timer);
        }
    }
}

function parseAnalyzerAnswer(answer: {
    content: string;
    structured?: unknown;
}): ValidationResult {
    if (answer.structured === undefined) {
        return parseBusinessRulesValidationResult(answer.content);
    }
    const fromTool = parseBusinessRulesValidationResult(answer.structured);
    if (!isParserFallback(fromTool) || !answer.content.trim()) {
        return fromTool;
    }
    // Only a text that carries a verdict replaces the unusable call: the
    // requirements, a status, or a stated need for more information. Chatter
    // keeps the parse failure visible.
    const fromText = parseBusinessRulesValidationResult(answer.content);
    const carriesVerdict =
        !!fromText.requirements ||
        !!fromText.status ||
        (fromText.needsMoreInfo && !isParserFallback(fromText));
    return carriesVerdict ? fromText : fromTool;
}

function isParserFallback(result: ValidationResult): boolean {
    if (!result.needsMoreInfo) {
        return false;
    }
    return (
        result.reason === 'parser_fallback' ||
        (result.missingInfo ?? '')
            .toLowerCase()
            .includes(PARSER_FALLBACK_FRAGMENT)
    );
}

/**
 * What the provider said when the call failed: its message, and the HTTP
 * status and response body the runner recorded, so a 401 or 404 says why.
 */
function providerFailure(state: RunState): string {
    const detail = state.trace.find((e) => e.kind === 'error')?.detail ?? {};
    return [
        String(detail.message ?? 'the model call failed'),
        detail.status !== undefined ? `HTTP ${String(detail.status)}` : '',
        typeof detail.responseBody === 'string'
            ? detail.responseBody.slice(0, 300)
            : '',
    ]
        .filter(Boolean)
        .join(' — ');
}
