import { randomUUID } from 'crypto';

import { generateText, jsonSchema, stepCountIs, tool } from 'ai';
import type { LanguageModelV4 } from '@ai-sdk/provider';

import { stableStepId } from '../run/step-id';
import { LOGIN_LEARNER_LIMITS, type LoginModelLoop } from './login-learner';
import { LlmUnavailableError } from './llm-gateway';
import { toModelTurnRequest, toSdkModelTurnResult } from './model-turn-frames';
import type { WorkerModelTurnClient } from './http-model-turn';

/** Output tokens a login turn may use: a sign-in is a few short tool calls, not a plan. */
export const LOGIN_TURN_MAX_OUTPUT_TOKENS = 1_500;

/**
 * The learner's model loop through the product's model-turn gateway (task 'runtime.plan', toolset 'runtime-login-v1', the same
 * client and auth the planner uses). Its own step cap: every explore and every save is one step. Anything model-bound goes through `LoginLearnerArgs.guard`
 * before it reaches here: the loop only carries the prompt and the tool results the learner already checked (canaries; values are masked by the cell).
 */
export function workerLoginLoop(a: { client: WorkerModelTurnClient; runId: string; attempt: number; runToken: string; role: string; signal?: AbortSignal }): LoginModelLoop {
    return async (prompt, handle) => {
        // This learning's own turn ids: the gateway keeps a receipt per turn id and refuses the id again with another body, so a
        // resumed workflow (whose explorations answer differently) learns under new ids, and within one learning a turn keeps its id.
        const learning = randomUUID();
        let turn = 0;
        const model: LanguageModelV4 = {
            specificationVersion: 'v4',
            provider: 'kodus-runtime-gateway',
            modelId: 'runtime.plan',
            supportedUrls: {},
            doGenerate: async (options) => {
                const request = toModelTurnRequest(
                    { runId: a.runId, attempt: a.attempt, turnId: stableStepId(a.runId, a.attempt, `login:${a.role}:${learning}:model:${turn++}`) },
                    {
                        prompt: options.prompt,
                        tools: options.tools ?? [],
                        ...(options.toolChoice ? { toolChoice: options.toolChoice } : {}),
                        maxOutputTokens: Math.min(options.maxOutputTokens !== undefined && options.maxOutputTokens > 0 ? options.maxOutputTokens : LOGIN_TURN_MAX_OUTPUT_TOKENS, LOGIN_TURN_MAX_OUTPUT_TOKENS),
                        ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
                    },
                    // Its own toolset: the gateway's frame check refuses the planner's tool names here, and these anywhere else.
                    'runtime-login-v1',
                );
                return toSdkModelTurnResult(request, await a.client.complete({ runId: a.runId, runToken: a.runToken, request, signal: options.abortSignal })).generation;
            },
            doStream: async () => {
                throw new LlmUnavailableError('Streaming model turns are unsupported');
            },
        };
        const open = jsonSchema<Record<string, unknown>>({ type: 'object', additionalProperties: true });
        await generateText({
            model,
            system: 'You write a sign-in for a web app with the tools you are given. You never see credentials.',
            messages: [{ role: 'user', content: prompt }],
            tools: {
                explore: tool({ description: 'Browser exploration, signed out: {steps, viewport, timeoutMs}. Only to look at the page (goto, read); never fill the form and never use placeholders here.', inputSchema: open, execute: async (input) => handle('explore', input) }),
                save_login: tool({ description: 'Save the sign-in: {steps, signedIn}. It is checked by signing in for real.', inputSchema: open, execute: async (input) => handle('save_login', input) }),
            },
            maxRetries: 0,
            stopWhen: stepCountIs(LOGIN_LEARNER_LIMITS.exploreRounds + LOGIN_LEARNER_LIMITS.saveAttempts + 2),
            ...(a.signal ? { abortSignal: a.signal } : {}),
        });
    };
}
