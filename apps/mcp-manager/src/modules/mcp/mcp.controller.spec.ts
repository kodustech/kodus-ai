import { ForbiddenException } from '@nestjs/common';

import { McpController } from './mcp.controller';

describe('McpController integration management', () => {
    const service: any = {
        organizationId: 'org-1',
        caller: { kind: 'service' },
    };
    const owner: any = {
        organizationId: 'org-1',
        caller: { kind: 'user', userId: 'u1', role: 'owner' },
    };
    const member: any = {
        organizationId: 'org-1',
        caller: { kind: 'user', userId: 'u2', role: 'contributor' },
    };

    const build = () => {
        const mcpService: any = new Proxy(
            {},
            { get: (target: any, key) => (target[key] ??= jest.fn()) },
        );
        return { controller: new McpController(mcpService), mcpService };
    };

    const changes: Array<
        [string, (c: McpController, request: any) => unknown, string]
    > = [
        [
            'update a connection',
            (c, r) => c.updateConnection({} as any, r),
            'updateConnection',
        ],
        [
            'delete a connection',
            (c, r) => c.deleteConnection('c1', r),
            'deleteConnection',
        ],
        [
            'change allowed tools',
            (c, r) =>
                c.updateAllowedTools('i1', { allowedTools: [] } as any, r),
            'updateAllowedTools',
        ],
        [
            'connect a provider',
            (c, r) => c.initiateConnection('kodusmcp', {} as any, r),
            'initiateConnection',
        ],
        [
            'connect with a token',
            (c, r) => c.connectManagedToken('i1', {} as any, r),
            'connectManagedToken',
        ],
        [
            'create an integration',
            (c, r) => c.createIntegration('custom', {} as any, r),
            'createIntegration',
        ],
        [
            'edit an integration',
            (c, r) => c.editIntegration('custom', 'i1', {} as any, r),
            'editIntegration',
        ],
        [
            'delete an integration',
            (c, r) => c.deleteIntegration('custom', 'i1', r),
            'deleteIntegration',
        ],
        [
            'finish an OAuth flow',
            (c, r) => c.finalizeOAuthIntegration('custom', {} as any, r),
            'finalizeOAuthIntegration',
        ],
        [
            'start an OAuth flow',
            (c, r) => c.initializeOAuthIntegration('custom', {} as any, r),
            'initiateOAuthIntegration',
        ],
    ];

    it.each(changes)(
        'lets the API and owners %s',
        (_label, call, serviceMethod) => {
            for (const request of [service, owner]) {
                const { controller, mcpService } = build();
                call(controller, request);
                expect(mcpService[serviceMethod]).toHaveBeenCalled();
            }
        },
    );

    it.each(changes)(
        'refuses members who cannot manage integrations to %s',
        (_label, call, serviceMethod) => {
            const { controller, mcpService } = build();
            expect(() => call(controller, member)).toThrow(ForbiddenException);
            expect(mcpService[serviceMethod]).not.toHaveBeenCalled();
        },
    );
});
