import { Injectable } from '@nestjs/common';

import { MCPManagerService } from '@libs/mcp-server/services/mcp-manager.service';

import {
    DeletionStep,
    DeletionStepContext,
    DeletionStepOutcome,
} from '../deletion-step';

/**
 * Deletes what mcp-manager holds for the organization: its connections,
 * closed with each provider, their OAuth states and its integrations.
 */
@Injectable()
export class McpStep implements DeletionStep {
    readonly name = 'mcp';

    constructor(private readonly mcpManager: MCPManagerService) {}

    async run(context: DeletionStepContext): Promise<DeletionStepOutcome> {
        context.report.mcp = await this.mcpManager.deleteOrganization(
            context.organizationId,
        );
        return { status: 'done' };
    }
}
