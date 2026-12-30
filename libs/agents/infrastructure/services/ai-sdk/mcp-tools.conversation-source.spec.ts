/**
 * Where the conversation happened travels from the agent to the memory tool
 * outside the model's arguments: the local MCP adapter's SDK client sends it
 * as the call's `_meta`, the Kodus MCP server hands it to the tool, and only
 * a first-party server is sent it.
 */
import * as http from 'node:http';
import { AddressInfo } from 'node:net';

import { McpServerFactory } from '@libs/mcp-server/services/mcp-server.factory';
import {
    CodeManagementTools,
    KodyIssuesTools,
    KodyRulesTools,
} from '@libs/mcp-server/tools';
import { McpToolAuthorizer } from '@libs/mcp-server/auth/mcp-tool-authorizer.service';
import { toMcpAuthInfo } from '@libs/mcp-server/auth/mcp-principal';
import { KODUS_MCP_INTEGRATION_ID } from '@libs/mcp-server/utils/mcp-auth.constants';
import { KodyRulesStatus } from '@libs/kodyRules/domain/interfaces/kodyRules.interface';

import { connectMcpTools } from './mcp-tools';

const savedAllowedPrivateHosts = process.env.API_ALLOWED_PRIVATE_HOSTS;
beforeAll(() => {
    process.env.API_ALLOWED_PRIVATE_HOSTS = '127.0.0.1,localhost';
});
afterAll(() => {
    if (savedAllowedPrivateHosts === undefined) {
        delete process.env.API_ALLOWED_PRIVATE_HOSTS;
    } else {
        process.env.API_ALLOWED_PRIVATE_HOSTS = savedAllowedPrivateHosts;
    }
});

const stub = () => ({}) as never;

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

describe('connectMcpTools: the conversation source of a write', () => {
    const createOrUpdateMemory = jest.fn();
    let server: http.Server;
    let url: string;

    beforeAll(async () => {
        const kodyRulesTools = new KodyRulesTools(
            { createOrUpdateMemory } as never,
            stub(),
            stub(),
            stub(),
        );
        const factory = new McpServerFactory(
            new CodeManagementTools(stub()),
            kodyRulesTools,
            new KodyIssuesTools(stub(), stub()),
            new McpToolAuthorizer(
                {
                    findOneOrganizationIdByTeamId: async () => 'org-1',
                } as never,
                { findIntegrationConfigFormatted: async () => [] } as never,
            ),
        );

        server = http.createServer((req, res) => {
            if (req.method !== 'POST') {
                res.writeHead(405).end();
                return;
            }
            let raw = '';
            req.on('data', (chunk) => (raw += chunk));
            req.on('end', async () => {
                // What McpAuthGuard sets for Kody's own signed token.
                (req as http.IncomingMessage & { auth?: unknown }).auth =
                    toMcpAuthInfo('token', {
                        kind: 'service',
                        organizationId: 'org-1',
                    });
                const { server: mcp, transport } = await factory.create();
                res.once('close', () => {
                    void transport.close().catch(() => undefined);
                    void mcp.close().catch(() => undefined);
                });
                await transport
                    .handleRequest(req, res, JSON.parse(raw))
                    .catch((error: unknown) => {
                        if (!res.headersSent) res.writeHead(500);
                        res.end(String(error));
                    });
            });
        });
        await new Promise<void>((resolve) => server.listen(0, resolve));
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    });

    afterAll(async () => {
        await new Promise((resolve) => server.close(resolve));
    });

    beforeEach(() => {
        createOrUpdateMemory.mockReset().mockResolvedValue({
            rule: {
                uuid: 'mem-1',
                title: 't',
                rule: 'r',
                status: KodyRulesStatus.PENDING,
                repositoryId: '42',
            },
            action: 'created',
            requiresApproval: true,
            link: 'https://app.kodus.io/settings/code-review/42/kody-rules',
        });
    });

    const createMemory = async (
        integrationId: string,
        callMeta?: Record<string, unknown>,
    ) => {
        const errors: string[] = [];
        const mcp = await connectMcpTools(
            [{ name: 'kodus', type: 'http', url, integrationId }],
            {
                callMeta,
                onError: (error, serverName) =>
                    errors.push(`${serverName}: ${error.message}`),
            },
        );
        try {
            const tool = mcp.tools.KODUS_CREATE_MEMORY;
            if (errors.length || !tool) {
                throw new Error(
                    `the Kodus MCP tools did not load: ${errors.join('; ') || 'no tools listed'}`,
                );
            }
            await tool.execute!(
                {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                    kodyRule: { title: 't', rule: 'r', repositoryId: '42' },
                },
                { toolCallId: 'c1', messages: [] } as never,
            );
            expect(createOrUpdateMemory).toHaveBeenCalledTimes(1);
            return createOrUpdateMemory.mock.calls[0][1];
        } finally {
            await mcp.close();
        }
    };

    it('reaches the memory tool of a first-party server', async () => {
        const memory = await createMemory(KODUS_MCP_INTEGRATION_ID, {
            'io.kodus/conversationSource': conversationSource,
        });

        expect(memory.conversationSource).toEqual(conversationSource);
    });

    it('is never sent to any other server', async () => {
        const memory = await createMemory('linear-default', {
            'io.kodus/conversationSource': conversationSource,
        });

        expect(memory).not.toHaveProperty('conversationSource');
    });

    it('leaves the write as it was when there is none', async () => {
        const memory = await createMemory(KODUS_MCP_INTEGRATION_ID);

        expect(memory).not.toHaveProperty('conversationSource');
    });
});
