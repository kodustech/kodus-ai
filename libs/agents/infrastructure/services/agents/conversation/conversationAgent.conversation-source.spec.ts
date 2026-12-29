/**
 * The thread's conversation source leaves the agent as MCP call metadata, not
 * as anything the model reads.
 */
import { mockTextModel } from '../__test-utils__/mock-model';

const modelRef: { model: any } = { model: null };
jest.mock('@libs/llm/model-invocation', () => ({
    declaredAnswerTokens: async (_slot: unknown, answer: number) => answer,
    resolveModelConfig: () => ({
        model: modelRef.model,
        callOptions: {},
        providerOptions: {},
        modelName: 'mock',
        usageIdentity: {},
    }),
}));
jest.mock('@langfuse/tracing', () => ({
    propagateAttributes: (_params: unknown, fn: () => unknown) => fn(),
    startActiveObservation: (_name: string, cb: (o: any) => unknown) =>
        cb({ update: () => undefined }),
}));
const mockConnectMcpTools = jest.fn();
jest.mock('../../ai-sdk/mcp-tools', () => ({
    connectMcpTools: (...args: unknown[]) => mockConnectMcpTools(...args),
}));

import { CONVERSATION_SOURCE_META_KEY } from '@libs/mcp-server/types/mcp-tool.interface';
import { setLlmObservability } from '@libs/llm/llm-observability';

import { ConversationAgentProvider } from './conversationAgent';

const conversationSource = {
    platformType: 'GITHUB',
    repository: { id: '42', name: 'acme/ledger' },
    pullRequest: { number: 7, url: 'https://github.com/acme/ledger/pull/7' },
    comment: {
        id: '99',
        url: 'https://github.com/acme/ledger/pull/7#discussion_r99',
    },
    requestedBy: { login: 'dev', id: '1' },
};

function run(prepareContext: Record<string, unknown>) {
    modelRef.model = mockTextModel('noted');
    setLlmObservability({
        runAiSdkLLMInSpan: jest.fn((p: any) => p.exec()),
    } as any);
    const provider = new ConversationAgentProvider(
        { findByKey: jest.fn().mockResolvedValue(null) } as any,
        { resolveTaskSlot: jest.fn().mockResolvedValue(null) } as any,
        {
            getConnections: jest
                .fn()
                .mockResolvedValue([
                    { name: 'kodus', type: 'http', url: 'http://mcp' },
                ]),
        } as any,
    );
    return provider.execute(
        'remember that ledger calls go through its client',
        {
            organizationAndTeamData: { organizationId: 'org1', teamId: 't1' },
            thread: { id: 'th1' },
            prepareContext: prepareContext as any,
            organizationAccess: {
                repositories: [{ id: '42', names: ['ledger'] }],
            },
        },
    );
}

beforeEach(() => {
    mockConnectMcpTools.mockReset().mockResolvedValue({
        tools: {},
        metadata: {},
        close: async () => undefined,
    });
});
afterEach(() => setLlmObservability(undefined));

describe('ConversationAgentProvider: where the conversation happened', () => {
    it('sends it with every call to the MCP tools', async () => {
        await run({ conversationSource });

        expect(mockConnectMcpTools).toHaveBeenCalledWith(
            expect.any(Array),
            expect.objectContaining({
                callMeta: {
                    [CONVERSATION_SOURCE_META_KEY]: conversationSource,
                },
            }),
        );
    });

    it('sends nothing when the thread has none', async () => {
        await run({});

        expect(mockConnectMcpTools.mock.calls[0][1].callMeta).toBeUndefined();
    });
});
