export const EXECUTOR_LIVENESS_TOKEN = Symbol.for('ExecutorLiveness');

/**
 * Which job executors are confirmed stopped. A stopped executor can no
 * longer write, so its unsettled attempts no longer hold a deletion. An
 * executor whose state cannot be confirmed is left out.
 */
export interface IExecutorLiveness {
    stopped(executorIds: string[]): Promise<Set<string>>;
}
