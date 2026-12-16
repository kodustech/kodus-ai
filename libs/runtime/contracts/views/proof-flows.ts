export interface SpecIdentity {
    repositoryId: string;
    spec: string;
}
export interface FlowMember extends SpecIdentity {
    mappedSha: string | null;
}
export interface FlowHealth {
    totalSpecs: number;
    quarantinedCount: number;
    activeCount: number;
    unknownCount: number;
    lastObservedAt: string | null;
}
export interface ProofFlow {
    flowId: string;
    name: string;
    description: string;
    version: number;
    updatedAt: string;
    specs: FlowMember[];
    health: FlowHealth;
}
export type SpecState = 'active' | 'quarantined';
export interface ProofSpec extends SpecIdentity {
    legacySpecQuarantine?: boolean;
    tests?: Array<{
        title: string;
        state: SpecState;
        signature: string | null;
        policy: 'automatic' | 'always' | 'never';
        reason: string | null;
        version: number;
        greenStreak: number;
    }>;
    state: SpecState;
    reason: string | null;
    version: number;
    greenStreak: number;
    recoveryTarget: number;
    verificationSha: string | null;
    changedAt: string | null;
    lastObservedAt: string | null;
    lastStatus: string | null;
    flows: Array<Pick<ProofFlow, 'flowId' | 'name'>>;
}
export interface SpecEvent {
    title?: string | null;
    eventKey: string;
    actor: string;
    reason: string | null;
    fromState: SpecState;
    toState: SpecState;
    suiteRunId: string | null;
    sha: string | null;
    evidence: unknown;
    createdAt: string;
}
export interface SuiteRunHistoryItem {
    suiteRunId: string;
    mode: string;
    state: string;
    mainSha: string;
    prNumber: number | null;
    prSha: string | null;
    requestedAt: string;
    finishedAt: string | null;
    passed: number;
    failed: number;
    notRun: number;
    shards: number;
}
export interface CatalogPage<T> {
    items: T[];
    total: number;
}
