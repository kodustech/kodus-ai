import type { NormalizedModel } from '@libs/llm/byok-config';
import { type Tool } from 'ai';
import { Inject, Injectable, Optional } from '@nestjs/common';

import type { AgentSpec } from '@libs/agent-harness/domain/contracts/agent.contract';
import type {
    ConversationStore,
    ToolContext,
} from '@libs/agent-harness/domain/contracts';
import { CONVERSATION_STORE_TOKEN } from '@libs/agents/infrastructure/persistence/mongo-conversation-store';
import { AiSdkAgentRunner } from '@libs/agent-harness/infrastructure/ai-sdk/ai-sdk-agent-runner';
import { AiSdkToolRegistry } from '@libs/agent-harness/infrastructure/ai-sdk/ai-sdk-tool-registry';
import { finalText } from '@libs/agent-harness/domain/run-state.util';
import type { RunState } from '@libs/agent-harness/domain/contracts/run-state.contract';

import { ParametersKey } from '@libs/core/domain/enums/parameters-key.enum';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { PermissionValidationService } from '@libs/ee/shared/services/permissionValidation.service';
import {
    IParametersService,
    PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/parameters/contracts/parameters.service.contract';

import { withLangfuseTrace } from '@libs/core/log/langfuse';
import { createLogger } from '@libs/core/log/logger';
import { LLM_TASK } from '@libs/llm/byok-config';
import { createAgentRunContext } from '@libs/llm/agent-run-context';
import { ByokErrorCounter } from '@libs/notifications/application/byok-error-counter.service';
import { MCPManagerService } from '@libs/mcp-server/services/mcp-manager.service';
import { SandboxInstance } from '@libs/sandbox/domain/contracts/sandbox.provider';

import {
    connectMcpTools,
    type ConnectedMcpTools,
} from '../../ai-sdk/mcp-tools';
import { buildNativeTools } from '../../ai-sdk/native-tools';
import {
    CONVERSATION_DECISION_TOOL,
    buildDecisionTool,
    grantIfAuthorized,
    readDecisions,
    writeCallsSinceLastRetraction,
} from './conversation-decision';
import { withVerifiedOutcome } from './conversation-outcome';
import {
    auditWriteTools,
    decisionDivergence,
    performedWrites,
    writeToolPredicate,
    type WriteToolEvent,
} from './conversation-tool-audit';
import {
    createWriteAuthorization,
    requireDeclaredAction,
} from './write-authorization';
import {
    ConversationMemberOperations,
    ConversationOrganizationAccess,
} from './conversation-access';
import { WriteGatePolicy } from './write-gate.policy';
import { WriteTruthPolicy } from './write-truth.policy';
import { DecisionLoopPolicy } from './decision-loop.policy';
import { ForceTextFinalizePolicy } from '@libs/agent-harness/infrastructure/policies/force-text-finalize.policy';
import {
    conversationAnswerTokens,
    conversationMessageBudget,
    conversationCompression,
} from './conversation-window';
import {
    buildSystemPrompt,
    fitConversationPrompt,
    type ConversationThreadContext,
} from './conversation-prompt';
import {
    CONVERSATION_FALLBACK_MESSAGE,
    CONVERSATION_PROVIDER_ERROR_MESSAGE,
    CONVERSATION_TIMEOUT_MESSAGE,
    normalizeConversationResponse,
} from './conversation-response.util';

/**
 * Upper bound on the ReAct tool-calling loop. Replaces the legacy
 * `replanPolicy.maxReplans` — the AI SDK runs native tool calling and we stop
 * after this many steps (`stepCountIs`). Generous enough for multi-tool repo
 * exploration, bounded so a stuck loop can't run away.
 */
const CONVERSATION_MAX_STEPS = 12;

/** A member can ask for several things at once, each found, read and called. */
const MEMBER_MAX_STEPS = 20;

/** Someone is waiting for the answer in a chat. */
const MEMBER_RUN_TIMEOUT_MS = 3 * 60 * 1000;

/** Of the message budget, what the first prompt may take: the rest is for
 *  the tool results of the steps after it. */
const PROMPT_SHARE_OF_BUDGET = 0.75;

/**
 * How many prior messages of the thread travel back into the prompt. Enough to
 * carry an offer and its confirmation without dragging a long thread into every
 * turn.
 */
const CONVERSATION_HISTORY_TURNS = 10;

/** A conversation that may use nothing of the organization. */
const NO_MCP_TOOLS: ConnectedMcpTools = {
    tools: {},
    metadata: {},
    close: async () => undefined,
};

/**
 * Thread identifier passed by the caller. Structurally compatible with the
 * legacy flow engine's `Thread` ({ id, metadata }) but typed locally so this
 * agent has no flow-engine dependency. Used only for log correlation now —
 * the conversation history travels in `prepareContext` (rebuilt from the PR
 * comment thread), not in any flow-managed session store.
 */
interface ConversationThread {
    id?: unknown;
    metadata?: Record<string, unknown>;
}

/**
 * Conversation agent ("chat with Kody") rebuilt on the Vercel AI SDK.
 *
 * Replaces the former flow-engine orchestration (createOrchestration +
 * REACT planner + createMCPAdapter + createTool + callAgent) with a thin
 * native loop: this provider resolves ONLY the BYOK slot and exposes MCP +
 * sandbox tools as AI SDK tools, then hands them to the AiSdkAgentRunner →
 * `LLM.run` (the one door to the model), which owns model resolution, the
 * tool-calling loop, prompt-cache, and the cost span, until it answers or
 * hits `CONVERSATION_MAX_STEPS`.
 */
@Injectable()
export class ConversationAgentProvider {
    private readonly logger = createLogger(ConversationAgentProvider.name);

    constructor(
        @Inject(PARAMETERS_SERVICE_TOKEN)
        private readonly parametersService: IParametersService,
        private readonly permissionValidationService: PermissionValidationService,
        private readonly mcpManagerService?: MCPManagerService,
        @Optional() private readonly byokErrorCounter?: ByokErrorCounter,
        // Conversation record (kodus-agent-sessions). Optional so callers that
        // don't bind it (tests, lean wirings) still construct the agent.
        @Optional()
        @Inject(CONVERSATION_STORE_TOKEN)
        private readonly conversationStore?: ConversationStore,
    ) {}

    async execute(
        prompt: string,
        context?: {
            organizationAndTeamData: OrganizationAndTeamData;
            prepareContext?: ConversationThreadContext;
            thread?: ConversationThread;
            /**
             * Opens the PR's checkout on the first repository tool call, the
             * same sandbox for every call (`openOnFirstUse`). Absent: no
             * repository tools.
             */
            openSandbox?: () => Promise<SandboxInstance>;
            /**
             * What of the organization this conversation may use. Absent:
             * none of its MCP servers is connected.
             */
            organizationAccess?: ConversationOrganizationAccess;
            /**
             * What the member talking to Kody can ask the API for. A change
             * is only proposed here and runs when they confirm it, so this
             * turn declares and performs no write.
             */
            memberOperations?: ConversationMemberOperations;
        },
    ): Promise<string> {
        const {
            organizationAndTeamData,
            prepareContext,
            thread,
            openSandbox,
            organizationAccess,
            memberOperations,
        } = context || ({} as any);

        if (!organizationAndTeamData?.organizationId) {
            throw new Error(
                'Organization and team data with organizationId is required.',
            );
        }

        if (!thread) {
            throw new Error('thread and team data is required.');
        }

        const userLanguage = await this.getLanguage(organizationAndTeamData);

        this.logger.log({
            message: 'Starting conversation agent execution',
            context: ConversationAgentProvider.name,
            serviceName: ConversationAgentProvider.name,
            metadata: { organizationAndTeamData, thread, userLanguage },
        });

        // The resolved slot the conversation task uses — provider/model/params
        // read off it directly (no `{main,fallback}` carrier).
        const slot = await this.resolveBYOKSlot(organizationAndTeamData);

        // The agent resolves ONLY the slot — LLM.run (inside the runner) owns the
        // model, tuning, reasoning, prompt-cache and the cost span.

        // Tools: MCP (memory, integrations) + native sandbox tools (grep,
        // readFile, listDir, exec). Both are plain AI SDK tools, carried into
        // the harness as-is by AiSdkToolRegistry (no schema round-trip).
        const mcp = organizationAccess
            ? await this.connectMcp(organizationAndTeamData, organizationAccess)
            : NO_MCP_TOOLS;

        this.logger.log({
            message: 'Conversation agent MCP tools connected',
            context: ConversationAgentProvider.name,
            metadata: {
                organizationAndTeamData,
                threadId: thread?.id?.toString(),
                mcpToolCount: Object.keys(mcp.tools).length,
                proactiveTools: Object.entries(mcp.metadata)
                    .filter(([, meta]) => meta.proactiveHint)
                    .map(([name]) => name),
            },
        });

        // What this turn actually changed. Drives both the honesty note the
        // model sees mid-run and the footer the developer reads at the end.
        const writes: WriteToolEvent[] = [];

        // Writes run only once the agent has declared the action and quoted the
        // developer asking for it; the policy below grants that. Sandbox tools
        // pass through both layers untouched — they read the checked-out repo,
        // never org state, so a grep is not an action the agent performed.
        const writeAuthorization = createWriteAuthorization();
        const isWriteTool = writeToolPredicate(mcp.metadata);

        // The guard sits OUTSIDE the audit: a refused call must never reach the
        // audited execute, or a write that was stopped gets logged — and
        // counted by the divergence check — as one that happened.
        const tools: Record<string, Tool> = requireDeclaredAction(
            auditWriteTools(
                {
                    ...mcp.tools,
                    ...(openSandbox ? buildNativeTools(openSandbox) : {}),
                    ...(memberOperations
                        ? memberOperations.tools
                        : // Grants within the step it runs in, so a decision
                          // and a write emitted together are not refused.
                          buildDecisionTool((decision) =>
                              grantIfAuthorized(
                                  decision,
                                  prompt,
                                  writeAuthorization,
                              ),
                          )),
                },
                mcp.metadata,
                (event) => (
                    writes.push(event),
                    this.logger[event.error ? 'error' : 'log']({
                        message: event.error
                            ? `Conversation agent write tool ${event.tool} failed`
                            : `Conversation agent called write tool ${event.tool}`,
                        context: ConversationAgentProvider.name,
                        serviceName: ConversationAgentProvider.name,
                        metadata: {
                            organizationAndTeamData,
                            threadId: thread.id?.toString(),
                            repositoryId:
                                prepareContext?.repository?.id?.toString(),
                            developer: prepareContext?.gitUser?.username,
                            tool: event.tool,
                            failed: Boolean(event.error),
                            error: event.error,
                            // Debugging record of what the tool handed back — the
                            // reply shows the developer the link, not this.
                            result: event.result,
                        },
                    })
                ),
            ),
            isWriteTool,
            writeAuthorization,
        );
        // Single runtime: the conversation runs as an AgentSpec on the harness
        // AiSdkAgentRunner. LLM.run (inside) resolves the model + prompt-cache +
        // reasoning from the slot and records the cost span; the spec carries only
        // the harness concerns + the cost labels. maxSteps applies the ReAct bound.
        const answerTokens = conversationAnswerTokens(slot);
        const runner = new AiSdkAgentRunner(slot, {
            organizationId: organizationAndTeamData.organizationId?.toString(),
            reporter: this.byokErrorCounter
                ? (e) => void this.byokErrorCounter!.record(e)
                : undefined,
        });
        const systemPrompt = buildSystemPrompt(userLanguage, {
            outsidePullRequest: Boolean(memberOperations),
        });
        const registry = new AiSdkToolRegistry(tools);
        const windowParams = {
            slot,
            systemPrompt,
            // With their input schemas: what the provider is sent.
            tools: registry.definitions(),
            answerTokens,
        };
        const spec: AgentSpec = {
            id: 'conversation',
            agentName: 'ConversationalAgent',
            runName: 'conversationAgent',
            phase: 'conversation',
            spanName: 'ConversationalAgent::conversationAgent',
            systemPrompt,
            tools: registry,
            ...(memberOperations
                ? {}
                : { resultToolName: CONVERSATION_DECISION_TOOL }),
            policies: [
                ...(memberOperations
                    ? [
                          // A search that keeps coming back empty would spend
                          // every step and answer nothing.
                          new ForceTextFinalizePolicy({
                              answerDescription:
                                  'your answer to the person, saying what you found and what you did not find',
                              noToolsOnLastStep: true,
                          }),
                      ]
                    : [
                          new WriteGatePolicy(prompt, writeAuthorization),
                          // Only writes that reached the tool and returned: a
                          // refused call never reaches the audit, a failed one
                          // carries `error`.
                          new WriteTruthPolicy(() => performedWrites(writes)),
                          new DecisionLoopPolicy(),
                      ]),
                // A PR diff a tool read is re-sent on every step: without
                // this, one large PR overflowed the model's window (#2233).
                await conversationCompression(windowParams),
            ],
            maxSteps: memberOperations
                ? MEMBER_MAX_STEPS
                : CONVERSATION_MAX_STEPS,
            // Conversation keeps its own max-output default, sized to the
            // slot's window (#2233): LLM.run applies it only when the slot
            // leaves `maxOutputTokens` unset. Temperature is deliberately not
            // set: the slot owns it, and LLM.run withholds it for providers
            // that reject a fixed value (e.g. Anthropic 4.7+, kimi-k2.7-code).
            maxOutputTokens: answerTokens,
        };

        // Standard run context: signal + hard timeout, same guarantee as the
        // code-review and business agents (a stuck run can't run forever).
        const { ctx, cleanup } = createAgentRunContext({
            runId: `conversation:${organizationAndTeamData.organizationId}`,
            ...(memberOperations ? { timeoutMs: MEMBER_RUN_TIMEOUT_MS } : {}),
        });

        try {
            // The PR thread strips Kody's own replies on every platform, so an
            // offer it made last turn survives only in the conversation record.
            // Replay it — otherwise a bare "yes, do it" resolves to nothing.
            const seedMessages = await this.loadThreadHistory(
                thread,
                organizationAndTeamData,
            );

            // The developer's message goes whole; the context around it
            // takes the cut, the PR description first. A quarter of the
            // budget stays for what the tools read in later steps (#2793
            // review).
            const preparedPrompt = fitConversationPrompt(
                {
                    prompt,
                    userLanguage,
                    prepareContext,
                    organizationAndTeamData,
                    availableTools: Object.keys(tools),
                    toolMetadata: mcp.metadata,
                    hasSandbox: Boolean(openSandbox),
                    guidance: memberOperations?.guidance,
                    outsidePullRequest: Boolean(memberOperations),
                    priorTurns: seedMessages,
                },
                Math.floor(
                    (await conversationMessageBudget(windowParams)) *
                        PROMPT_SHARE_OF_BUDGET,
                ),
            );

            // withLangfuseTrace -> TRACE level (session/user): a thread is a
            // session, so every turn of the same conversation reads as one unit.
            // The per-call OBSERVATION telemetry is built by LLM.run from the raw
            // `telemetryMetadata` the runner forwards (no hand-built SDK payload).
            const state = await withLangfuseTrace(
                {
                    traceName: 'conversationAgent',
                    sessionId: thread.id?.toString(),
                    userId: organizationAndTeamData.organizationId?.toString(),
                    metadata: {
                        organizationId:
                            organizationAndTeamData.organizationId?.toString(),
                        teamId: organizationAndTeamData.teamId?.toString(),
                        threadId: thread.id?.toString(),
                        repositoryId:
                            prepareContext?.repository?.id?.toString(),
                    },
                    // The developer's message, not the assembled context block.
                    input: prompt,
                },
                () =>
                    runner.run(
                        spec,
                        {
                            prompt: preparedPrompt,
                            telemetryMetadata: {
                                organizationId:
                                    organizationAndTeamData.organizationId?.toString(),
                                teamId: organizationAndTeamData.teamId?.toString(),
                                repositoryId:
                                    prepareContext?.repository?.id?.toString(),
                                provider: slot?.provider,
                            },
                        },
                        ctx,
                    ),
                (runState) => finalText(runState),
            );

            // Cost is recorded by LLM.run's span (inside the runner) — ONE place,
            // same schema (agentName/phase/type/gen_ai.usage.*). No manual record.
            const finishReason = state.stopReason ?? state.status;

            const answer = finalText(state);

            // What the agent said it would do, against what the tools did. A
            // gap here is the failure this whole mechanism exists to catch, and
            // it is invisible to the developer by design — the reply carries no
            // tool report — so it has to be visible to us.
            this.reportDecisionDivergence(
                state.steps,
                writes,
                // A tool the run offers that is not a write: the sandbox reads.
                (name) =>
                    Object.prototype.hasOwnProperty.call(tools, name) &&
                    !isWriteTool(name),
                isWriteTool,
                organizationAndTeamData,
                thread,
            );

            this.logger.log({
                message: 'Finish conversation agent execution',
                context: ConversationAgentProvider.name,
                serviceName: ConversationAgentProvider.name,
                metadata: {
                    organizationAndTeamData,
                    thread,
                    steps: state.steps.length,
                    usage: state.usage,
                },
            });

            let response = normalizeConversationResponse(answer);

            // Never-empty guard — the lightweight equivalent of the legacy ReAct
            // `forceFinalAnswer`. When the main run yields nothing usable (e.g.
            // the model froze under the tool ceremony), retry ONCE with a
            // stripped, conversation-only prompt and no tools before giving up.
            // With member operations there is no such retry: it would answer about
            // their workspace without anything the run read.
            if (response === null && !memberOperations) {
                this.logger.warn({
                    message:
                        'Conversation agent produced no usable response; retrying minimal',
                    context: ConversationAgentProvider.name,
                    serviceName: ConversationAgentProvider.name,
                    metadata: {
                        organizationAndTeamData,
                        thread,
                        rawResult: answer,
                    },
                });
                response = await this.forceAnswer(
                    runner,
                    userLanguage,
                    prompt,
                    ctx,
                    answerTokens,
                    prepareContext?.platformType,
                );
            }

            // The text the user actually sees: the agent's answer (possibly from
            // the minimal retry), or a fallback when both produced nothing
            // usable. A run that ENDED IN ERROR (provider down/blocked — zero
            // tokens) gets the technical-issue message, not the "add more
            // context" nudge, which would blame the user for an outage.
            // The model narrates; the tools are the record. Reconcile the two
            // before anyone reads the reply.
            const userFacing = response
                ? withVerifiedOutcome(response, writes)
                : memberOperations && ctx.signal.aborted
                  ? CONVERSATION_TIMEOUT_MESSAGE
                  : finishReason === 'error'
                    ? CONVERSATION_PROVIDER_ERROR_MESSAGE
                    : CONVERSATION_FALLBACK_MESSAGE;

            // Persist the exchange to `kodus-agent-sessions` (best-effort —
            // never blocks the reply). Records the turn even when it fell back,
            // so the conversation record captures failed turns too. Keyed by the
            // caller's thread id; the user turn is the RAW prompt (not the
            // assembled context block).
            await this.persistConversationTurn(
                thread,
                prompt,
                userFacing,
                organizationAndTeamData,
                prepareContext,
            );

            return userFacing;
        } catch (error) {
            this.logger.error({
                message: 'Error during conversation agent execution',
                context: ConversationAgentProvider.name,
                serviceName: ConversationAgentProvider.name,
                metadata: { error, organizationAndTeamData, thread },
            });
            throw error;
        } finally {
            cleanup();
            await mcp.close();
        }
    }

    /**
     * Last-resort minimal answer pass — the lightweight equivalent of the
     * legacy ReAct `forceFinalAnswer`. When the main run returns nothing usable
     * (e.g. the model froze on the tool ceremony), retry ONCE with just the
     * system prompt and the raw user message: no tools, no PR context, single
     * step. Returns the normalized text, or null if it still produced nothing.
     */
    private async forceAnswer(
        runner: AiSdkAgentRunner,
        userLanguage: string,
        prompt: string,
        ctx: ToolContext,
        answerTokens: number,
        platformType?: string,
    ): Promise<string | null> {
        try {
            // The system prompt carries per-host rules (Forgejo); without
            // the host the retry could state the wrong one.
            const host = platformType
                ? `\n\nThis thread is on ${platformType}.`
                : '';
            const spec: AgentSpec = {
                id: 'conversation-retry',
                agentName: 'ConversationalAgent',
                runName: 'conversationAgent',
                phase: 'conversation-retry',
                spanName: 'ConversationalAgent::conversationAgent',
                systemPrompt: buildSystemPrompt(userLanguage),
                tools: new AiSdkToolRegistry({}),
                policies: [],
                maxSteps: 1,
                maxOutputTokens: answerTokens,
            };

            const state = await runner.run(
                spec,
                {
                    prompt: `Reply to the user's message below. Write your reply in ${userLanguage} — do NOT switch to the language the user wrote in:${host}\n\n${prompt}`,
                },
                ctx,
            );

            // Cost recorded by LLM.run's span (phase 'conversation-retry') — the
            // reused runner carries the same slot, so the retry bills identically.
            return normalizeConversationResponse(finalText(state));
        } catch (error) {
            this.logger.warn({
                message: 'Conversation retry (forceAnswer) failed',
                context: ConversationAgentProvider.name,
                error,
            });
            return null;
        }
    }

    /**
     * Compare the turn's declared intent with the writes that actually ran.
     * `act` with nothing executed means the agent told the developer it did
     * something it did not do.
     */
    private reportDecisionDivergence(
        steps: RunState['steps'],
        writes: readonly WriteToolEvent[],
        isReadOnlyTool: (name: string) => boolean,
        isWriteTool: (name: string) => boolean,
        organizationAndTeamData: OrganizationAndTeamData,
        thread: ConversationThread,
    ): void {
        const decisions = readDecisions(steps);
        const decision = decisions.at(-1);
        const calledWriteTools = writeCallsSinceLastRetraction(
            steps,
            isWriteTool,
        );
        const divergence = decisionDivergence(
            decisions,
            writes,
            isReadOnlyTool,
            calledWriteTools,
        );
        if (!divergence) return;

        const base = {
            context: ConversationAgentProvider.name,
            serviceName: ConversationAgentProvider.name,
        };
        const threadId = thread?.id?.toString();

        if (divergence.kind === 'unperformed') {
            this.logger.error({
                ...base,
                message:
                    'Conversation agent declared an action it never performed',
                metadata: {
                    organizationAndTeamData,
                    threadId,
                    intendedTool: divergence.tool,
                    authorizingQuote: decisions.find(
                        (d) => d.intent === 'act' && d.tool === divergence.tool,
                    )?.authorizingQuote,
                },
            });
            return;
        }

        if (divergence.kind === 'failed') {
            // The failed write is already logged as an error by the audit, and
            // the agent saw it: this only ties it to the decision.
            this.logger.warn({
                ...base,
                message:
                    'Conversation agent declared an action whose write failed',
                metadata: {
                    organizationAndTeamData,
                    threadId,
                    intendedTool: decision?.tool,
                    tools: divergence.tools,
                },
            });
            return;
        }

        this.logger.error({
            ...base,
            message: 'Conversation agent wrote without declaring an action',
            metadata: {
                organizationAndTeamData,
                threadId,
                intent: decision?.intent ?? 'none',
                tools: divergence.tools,
            },
        });
    }

    /**
     * The tail of this thread's conversation record, oldest first. Best-effort:
     * the store swallows its own errors and a miss just means the agent answers
     * without prior turns.
     */
    private async loadThreadHistory(
        thread: ConversationThread,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<Array<{ role: 'user' | 'assistant'; content: string }>> {
        const threadId = thread?.id != null ? String(thread.id) : '';
        if (!this.conversationStore || !threadId) {
            return [];
        }

        try {
            const organizationId =
                organizationAndTeamData?.organizationId?.toString();
            const current = await this.conversationStore.load(threadId, {
                organizationId,
            });
            // A conversation stored before thread ids became a digest is under
            // its earlier id, and new turns go to the current one, so both are
            // read, the earlier first. That id could be shared, so it is read
            // only within the organization.
            const legacyThreadId = thread?.metadata?.legacyThreadId;
            const earlier =
                organizationId &&
                typeof legacyThreadId === 'string' &&
                legacyThreadId !== '' &&
                legacyThreadId !== threadId
                    ? await this.conversationStore.load(legacyThreadId, {
                          organizationId,
                      })
                    : [];
            const messages = [...earlier, ...current];
            return messages
                .filter(
                    (m) =>
                        (m.role === 'user' || m.role === 'assistant') &&
                        typeof m.content === 'string' &&
                        m.content.length > 0,
                )
                .slice(-CONVERSATION_HISTORY_TURNS)
                .map((m) => ({
                    role: m.role as 'user' | 'assistant',
                    content: m.content,
                }));
        } catch (error) {
            this.logger.warn({
                message:
                    'Failed to load conversation history; answering without it',
                context: ConversationAgentProvider.name,
                metadata: { threadId },
                error,
            });
            return [];
        }
    }

    /**
     * Append the user/assistant exchange to the conversation record
     * (`kodus-agent-sessions`) keyed by the thread id. Best-effort and fully
     * isolated: the store swallows its own errors, and this wrapper guards the
     * no-store / no-thread-id cases so a record failure can never affect the
     * reply that was already produced.
     */
    private async persistConversationTurn(
        thread: ConversationThread,
        userPrompt: string,
        assistantResponse: string,
        organizationAndTeamData: OrganizationAndTeamData,
        prepareContext?: ConversationThreadContext,
    ): Promise<void> {
        if (!this.conversationStore) {
            return;
        }

        const threadId = thread?.id != null ? String(thread.id) : '';
        if (!threadId) {
            return;
        }

        const channel = thread?.metadata?.channel;

        await this.conversationStore.append(
            threadId,
            [
                { role: 'user', content: userPrompt },
                { role: 'assistant', content: assistantResponse },
            ],
            {
                organizationId:
                    organizationAndTeamData?.organizationId?.toString(),
                teamId: organizationAndTeamData?.teamId?.toString(),
                repositoryId: prepareContext?.repository?.id?.toString(),
                channel: typeof channel === 'string' ? channel : undefined,
            },
        );
    }

    /**
     * Resolve the BYOK model slot for the org's `conversation` task: source the
     * raw config and route it through `resolveTaskSlot` (StaticTaskStrategy over
     * `models[]`/`routing`), so a non-v2/managed/BLOCKED config yields
     * `undefined` → the env/managed default.
     */
    private async resolveBYOKSlot(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<NormalizedModel | undefined> {
        return (
            (await this.permissionValidationService.resolveTaskSlot(
                organizationAndTeamData,
                LLM_TASK.conversation,
            )) ?? undefined
        );
    }

    /**
     * Connect to the org's MCP servers and expose their tools. Never throws:
     * if MCP is offline the agent proceeds with sandbox/no tools (parity with
     * the legacy "MCP offline, prosseguindo" path).
     */
    private async connectMcp(
        organizationAndTeamData: OrganizationAndTeamData,
        access: ConversationOrganizationAccess,
    ): Promise<ConnectedMcpTools> {
        const servers =
            (await this.mcpManagerService?.getConnections(
                organizationAndTeamData,
                true,
                { repositories: access.repositories },
            )) ?? [];

        if (!servers.length) {
            this.logger.warn({
                message:
                    'ConversationAgent: no MCP connections available for this organization/team.',
                context: ConversationAgentProvider.name,
                metadata: {
                    organizationId: organizationAndTeamData?.organizationId,
                    teamId: organizationAndTeamData?.teamId,
                },
            });
            return NO_MCP_TOOLS;
        }

        return connectMcpTools(servers, {
            logContext: {
                organizationId: organizationAndTeamData?.organizationId,
                teamId: organizationAndTeamData?.teamId,
            },
            onError: (error, serverName) => {
                this.logger.warn({
                    message: `ConversationAgent: MCP server '${serverName}' failed to connect, continuing.`,
                    context: ConversationAgentProvider.name,
                    error,
                });
            },
        });
    }

    private async getLanguage(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<string> {
        let language = null;

        if (organizationAndTeamData && organizationAndTeamData.teamId) {
            language = await this.parametersService.findByKey(
                ParametersKey.LANGUAGE_CONFIG,
                organizationAndTeamData,
            );
        }

        if (!language) {
            return 'en-US';
        }

        return language?.configValue || 'en-US';
    }
}
