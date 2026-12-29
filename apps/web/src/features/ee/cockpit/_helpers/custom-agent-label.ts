/** The label of a custom agent; findings stored without a name show a short id. */
export const customAgentLabel = (agentId: string, agentName?: string | null) =>
    agentName || `Agent ${agentId.slice(0, 8)}`;
