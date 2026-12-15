import { RabbitMQErrorHandler } from '../../rabbitmq-error.handler';
import {
    ReactionSyncDeadlineError,
    ReactionSyncAbortedError,
} from '@libs/code-review/domain/codeReviewFeedback/errors/reaction-sync-aborted.error';
import { CodeReviewFeedbackConsumer } from './codeReviewFeedback.consumer';

it('republishes only unfinished repository/PR pairs after a deadline', async () => {
    const refs = ['a', 'b'].map((repositoryId) => ({
        repositoryId,
        number: 2,
    }));
    const error = new ReactionSyncDeadlineError([], refs);
    const consumer = new CodeReviewFeedbackConsumer(
        { execute: jest.fn().mockRejectedValue(error) } as any,
        {
            runInSpan: (_: string, run: Function) =>
                run({ setAttributes: jest.fn() }),
        } as any,
    );
    const message = {
        payload: { teamId: 'team', automationExecutionsPRs: [1, 2] },
    };
    const raw = { content: Buffer.from(JSON.stringify(message)) };
    await expect(
        consumer.handleSyncCodeReviewReactions(message, raw as any),
    ).rejects.toBe(error);
    expect(JSON.parse(raw.content.toString())).toEqual({
        payload: {
            teamId: 'team',
            automationExecutionsPRs: [2],
            pullRequestRefs: refs,
        },
    });
});

it.each(['deadline', 'rate-limit'])(
    'resumes sixty PRs across six %s budgets but dead-letters consecutive stalls',
    async (reason) => {
        const publish = jest.fn().mockResolvedValue(undefined);
        const handler = new RabbitMQErrorHandler(
            { publish } as any,
            {
                get: (key: string) => (key.endsWith('MAX_RETRIES') ? 3 : 1000),
            } as any,
        );
        const channel = { ack: jest.fn(), nack: jest.fn() };
        const refs = Array.from({ length: 60 }, (_, i) => ({
            repositoryId: 'repo',
            number: i + 1,
        }));
        const execute = jest.fn();
        const consumer = new CodeReviewFeedbackConsumer(
            { execute } as any,
            {
                runInSpan: (_: string, run: Function) =>
                    run({ setAttributes: jest.fn() }),
            } as any,
        );
        const raw: any = {
            properties: { headers: { 'x-retry-count': 3 }, messageId: 'sync' },
            fields: {
                exchange: 'orchestrator.exchange',
                routingKey: 'codeReviewFeedback.syncCodeReviewReactions',
            },
            content: Buffer.from(
                JSON.stringify({
                    payload: {
                        teamId: 'team',
                        automationExecutionsPRs: refs.map((r) => r.number),
                    },
                }),
            ),
        };
        const attempt = async (offset: number, completed: number) => {
            const unread = refs.slice(offset + completed);
            const failure =
                reason === 'deadline'
                    ? new ReactionSyncDeadlineError(
                          [],
                          unread,
                          refs.length - offset,
                      )
                    : Object.assign(
                          new ReactionSyncAbortedError({
                              resetAt: new Date(Date.now() + 60000),
                              message: '429',
                              partialReactions: [],
                          }),
                          {
                              unreadRefs: unread,
                              batchSize: refs.length - offset,
                          },
                      );
            execute.mockRejectedValueOnce(failure);
            const error = await consumer
                .handleSyncCodeReviewReactions(
                    JSON.parse(raw.content.toString()),
                    raw,
                )
                .catch((err) => err);
            await handler.handle(channel, raw, error);
            const [exchange, , content, properties] =
                publish.mock.calls.at(-1)!;
            raw.content = content;
            raw.properties = properties;
            return exchange;
        };
        for (let offset = 0; offset < 50; offset += 10) {
            expect(await attempt(offset, 10)).toBe('kodus.retry');
            expect(raw.properties.headers['kodus-retry-target']).toBe(
                'orchestrator.exchange',
            );
            expect(raw.properties.headers['x-retry-count']).toBe(0);
            expect(raw.properties.headers['kodus-retry-bucket']).toBe(
                reason === 'deadline' ? '1000' : '600000',
            );
            expect(
                JSON.parse(raw.content.toString()).payload.pullRequestRefs,
            ).toEqual(refs.slice(offset + 10));
        }
        const finalBatch = JSON.parse(raw.content.toString());
        const start = jest.spyOn(Date, 'now').mockReturnValue(1000);
        try {
            await consumer.handleSyncCodeReviewReactions(finalBatch, raw);
        } finally {
            start.mockRestore();
        }
        expect(execute).toHaveBeenLastCalledWith(finalBatch.payload, 241000);
        for (let retry = 1; retry <= 3; retry++) {
            expect(await attempt(50, 0)).toBe('kodus.retry');
            expect(raw.properties.headers['x-retry-count']).toBe(retry);
        }
        expect(await attempt(50, 0)).toBe('orchestrator.exchange.dlx');
    },
);
