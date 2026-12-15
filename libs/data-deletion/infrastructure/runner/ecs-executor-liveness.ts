import { DescribeTasksCommand, ECSClient } from '@aws-sdk/client-ecs';
import { Inject, Injectable, Optional } from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';
import { IExecutorLiveness } from '@libs/data-deletion/domain/contracts/executor-liveness.contract';

const ECS_TASK_ARN = /^arn:aws[\w-]*:ecs:([\w-]+):\d+:task\/([^/]+)\/[\w-]+$/;
export const ECS_DESCRIBE_TASKS = Symbol.for('EcsDescribeTasks');

type DescribeTasks = (input: {
    region: string;
    cluster: string;
    tasks: string[];
}) => Promise<{
    tasks?: Array<{ taskArn?: string; lastStatus?: string }>;
    failures?: Array<{ arn?: string; reason?: string }>;
}>;

/**
 * Asks ECS whether the tasks behind unsettled attempts have stopped. Only
 * ECS task ARNs can be confirmed; `host:pid` executors (self-hosted) never
 * are, and wait for an operator. Without the `ecs:DescribeTasks` permission
 * on the worker's role nothing is confirmed either.
 */
@Injectable()
export class EcsExecutorLiveness implements IExecutorLiveness {
    private readonly logger = createLogger(EcsExecutorLiveness.name);

    private readonly describe: DescribeTasks;

    constructor(
        @Optional()
        @Inject(ECS_DESCRIBE_TASKS)
        describe?: DescribeTasks,
    ) {
        this.describe = describe ?? sdkDescribeTasks;
    }

    async stopped(executorIds: string[]): Promise<Set<string>> {
        const byCluster = new Map<string, { region: string; arns: string[] }>();
        for (const id of new Set(executorIds)) {
            const match = ECS_TASK_ARN.exec(id);
            if (!match) continue;
            const [, region, cluster] = match;
            const key = `${region}/${cluster}`;
            const group = byCluster.get(key) ?? { region, arns: [] };
            group.arns.push(id);
            byCluster.set(key, group);
        }

        const stopped = new Set<string>();
        for (const [key, group] of byCluster) {
            for (let i = 0; i < group.arns.length; i += 100) {
                const batch = group.arns.slice(i, i + 100);
                try {
                    const result = await this.describe({
                        region: group.region,
                        cluster: key.split('/')[1],
                        tasks: batch,
                    });
                    for (const task of result.tasks ?? []) {
                        if (task.lastStatus === 'STOPPED' && task.taskArn) {
                            stopped.add(task.taskArn);
                        }
                    }
                    // ECS forgets stopped tasks after about an hour.
                    for (const failure of result.failures ?? []) {
                        if (failure.reason === 'MISSING' && failure.arn) {
                            stopped.add(failure.arn);
                        }
                    }
                } catch (error) {
                    this.logger.warn({
                        message:
                            'Could not ask ECS whether job executors stopped; an operator must confirm',
                        context: EcsExecutorLiveness.name,
                        error,
                        metadata: { cluster: key, tasks: batch.length },
                    });
                }
            }
        }
        return stopped;
    }
}

const clients = new Map<string, ECSClient>();

/** Credentials come from the task role, through the SDK's default chain. */
async function sdkDescribeTasks(input: {
    region: string;
    cluster: string;
    tasks: string[];
}) {
    let client = clients.get(input.region);
    if (!client) {
        client = new ECSClient({ region: input.region });
        clients.set(input.region, client);
    }
    return client.send(
        new DescribeTasksCommand({
            cluster: input.cluster,
            tasks: input.tasks,
        }),
    );
}
