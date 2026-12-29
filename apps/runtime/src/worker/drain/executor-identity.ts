import { assertExecutorSlot, AUTO_EXECUTOR_ID, type WorkerConfig } from '../../shared/config';

// RUNTIME_EXECUTOR_ID=@auto: the executor id is `<slot>-<ECS task id>`, read once at boot (worker/main.ts, before Nest
// starts) from the task metadata endpoint the ECS agent gives every container (ECS_CONTAINER_METADATA_URI_V4, `/task`).
// The slot is the field ServiceName (the ECS service the task belongs to; on EC2 it needs container agent >= 1.63.1,
// on Fargate it is there for every task of a service), the task id is the last segment of TaskARN. Every task then has
// an id of its own, including two tasks of one release: a starting task never recovers a live task's PENDING workflows,
// and a dead task's are recovered by the sweep (case 1 in run-engine.service). A task with no ServiceName (run outside a
// service, or an older agent) refuses to boot: without its service it cannot tell which tasks it drains.

/** The last segment of a task ARN (`arn:aws:ecs:<region>:<account>:task/<cluster>/<id>`, or the older `task/<id>`). */
export function taskIdOfArn(arn: unknown): string {
    if (typeof arn !== 'string' || !/^arn:aws[a-z-]*:ecs:[^:]*:[0-9]*:task\//.test(arn)) throw new Error(`RUNTIME_EXECUTOR_ID=${AUTO_EXECUTOR_ID}: the ECS task metadata has no TaskARN`);
    const id = arn.slice(arn.lastIndexOf('/') + 1);
    if (!/^[A-Za-z0-9-]{1,32}$/.test(id) && !/^[0-9a-f-]{36}$/.test(id)) throw new Error(`RUNTIME_EXECUTOR_ID=${AUTO_EXECUTOR_ID}: the task id in TaskARN is not an ECS task id`);
    return id;
}

/** The ECS service name in the task metadata: the slot a newer task of the same service drains. */
export function slotOfServiceName(serviceName: unknown): string {
    if (typeof serviceName !== 'string' || serviceName === '') {
        throw new Error(`RUNTIME_EXECUTOR_ID=${AUTO_EXECUTOR_ID}: the ECS task metadata has no ServiceName (the task must run in an ECS service; on EC2, container agent 1.63.1 or later)`);
    }
    return assertExecutorSlot(serviceName, `RUNTIME_EXECUTOR_ID=${AUTO_EXECUTOR_ID}: the ECS ServiceName`);
}

/** The config with its executor id and slot resolved; a fixed id comes back as it was. */
export async function resolveExecutorIdentity(config: WorkerConfig, fetchImpl: typeof fetch = fetch): Promise<WorkerConfig> {
    const auto = config.executorAuto;
    if (!auto) return config;
    let res: Response;
    try {
        res = await fetchImpl(`${auto.metadataUri}/task`, { signal: AbortSignal.timeout(5_000) });
    } catch (e) {
        throw new Error(`RUNTIME_EXECUTOR_ID=${AUTO_EXECUTOR_ID}: the ECS task metadata could not be read (${(e as Error)?.name ?? 'error'})`, { cause: e });
    }
    if (!res.ok) throw new Error(`RUNTIME_EXECUTOR_ID=${AUTO_EXECUTOR_ID}: the ECS task metadata answered ${res.status}`);
    let body: { TaskARN?: unknown; ServiceName?: unknown } | null;
    try {
        body = (await res.json()) as { TaskARN?: unknown; ServiceName?: unknown } | null;
    } catch (e) {
        throw new Error(`RUNTIME_EXECUTOR_ID=${AUTO_EXECUTOR_ID}: the ECS task metadata is not JSON`, { cause: e });
    }
    const slot = slotOfServiceName(body?.ServiceName);
    const executorId = `${slot}-${taskIdOfArn(body?.TaskARN)}`;
    return { ...config, executorId, executorAuto: { ...auto, slot } };
}
