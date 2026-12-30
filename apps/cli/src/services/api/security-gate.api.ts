import type {
    SecurityGateAnswer,
    SecurityGateQuery,
} from '../../types/security-gate.js';
import { request } from './api-core.js';
import type { ISecurityGateApi } from './api.interface.js';

type Requester = <T>(endpoint: string, options?: RequestInit) => Promise<T>;

/**
 * The release gate route, read with a team key. One attempt: a pipeline
 * decides what to do with a failure, and a retry would spend its rate limit.
 */
export class RealSecurityGateApi implements ISecurityGateApi {
    constructor(private readonly requester: Requester = request) {}

    async gate(
        teamKey: string,
        query: SecurityGateQuery,
    ): Promise<SecurityGateAnswer> {
        const params = new URLSearchParams({ repository: query.repository });
        if (query.failOn) params.set('failOn', query.failOn);
        if (query.commit) params.set('commit', query.commit);
        if (query.maxAge) params.set('maxAge', query.maxAge);
        return this.requester<SecurityGateAnswer>(
            `/cli/security-gate?${params.toString()}`,
            { headers: { 'X-Team-Key': teamKey } },
        );
    }
}
