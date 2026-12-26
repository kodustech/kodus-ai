import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

import type { ActionEvent, Author, Logger, Message, Thread } from 'chat';

import type { createLogger } from '@libs/core/log/logger';

import type { ChatApp } from './chat-app';
import type {
    ChatIdentity,
    OutgoingChatMessage,
    ProposedChange,
} from './chat-channels.types';
import type { ChatConnectionsService } from './chat-connections.service';
import type { ChatConversationService } from './chat-conversation.service';
import type { PostedNotice } from './persistence/chat-channels.repository';
import { cardsOf, outcomeText, proposalText, splitMessage } from './chat-text';
import { titleOf } from './proposal-text';

type AppLogger = ReturnType<typeof createLogger>;

const CONTEXT = 'ChatBridge';
/** A platform shows "typing" for some seconds at a time: Discord, for 10. */
const TYPING_MS = 8_000;
/** Longer than a change waits: the answer says it expired. */
const PROPOSAL_MS = 24 * 60 * 60 * 1000;
const EXPIRED_STATE_MS = 60 * 60 * 1000;
/** Someone who writes to Kody later than this is not answering its notice. */
const ANSWERED_WITHIN_MS = 24 * 60 * 60 * 1000;

const SORRY =
    'Something went wrong on my side and I could not answer. Try again in a moment.';

const INTERRUPTED =
    'I had to restart before finishing this one. Ask me again, please.';

export interface ChatBridgeOptions {
    app: ChatApp;
    conversation: ChatConversationService;
    connections: ChatConnectionsService;
    /** The Postgres pool the SDK keeps its threads in. */
    pool: unknown;
    logger: AppLogger;
    /** Told of each answer being written, so a shutdown can wait for it. */
    track: (work: Promise<unknown>) => void;
}

/**
 * A chat platform through the chat SDK. It turns what arrives into a
 * ChatConversationService call and draws what comes back, the same way for
 * every platform: what differs is in the ChatLine the platform opens.
 */
export async function openChat(options: ChatBridgeOptions) {
    const { app, connections, conversation, logger, track } = options;
    // ESM only, so loaded when used (see `externals` in webpack.config.js).
    const [sdk, { createPostgresState }] = await Promise.all([
        import('chat'),
        import('@chat-adapter/state-pg'),
    ]);
    const { Actions, Button, Card, CardText, Chat, LinkButton } = sdk;
    const sdkLogger = onlyProblems(logger, app);
    const line = await app.open({
        logger: sdkLogger,
        connected: (workspaceId) =>
            connections.workspace(app.platform, workspaceId),
    });
    const { adapter, card } = line;
    const state = createPostgresState({
        client: options.pool as never,
        keyPrefix: 'kody',
        // The migration creates its tables.
        autoCreateSchema: false,
        logger: sdkLogger,
    });
    const chat = new Chat({
        userName: 'kody',
        adapters: { [app.platform]: adapter },
        state,
        // Every message is answered; `inOrder` keeps a person's in sequence.
        concurrency: 'concurrent',
        logger: sdkLogger,
    });

    const queues = new Map<string, Promise<unknown>>();
    /** One thing at a time for the same key, in the order it arrived. */
    const inOrder = <T>(key: string, work: () => Promise<T>): Promise<T> => {
        const turn = (queues.get(key) ?? Promise.resolve()).then(work);
        const settled = turn
            .catch(() => undefined)
            .then(() => {
                if (queues.get(key) === settled) queues.delete(key);
            });
        queues.set(key, settled);
        track(settled);
        return turn;
    };
    /** Says, where an answer is being written, that it will not come. */
    const answering = new Set<() => Promise<unknown>>();

    const identityOf = (
        author: Author,
        threadId: string,
        /** Where a direct message comes from, when the platform does not say. */
        assumed?: string,
    ): ChatIdentity | undefined => {
        const workspaceId = line.workspaceOf(threadId) ?? assumed;
        return (
            workspaceId && {
                platform: app.platform,
                workspaceId,
                userId: author.userId,
                userName: author.fullName || author.userName,
            }
        );
    };

    // A button carries 100 characters at most, so it carries a key to them.
    const proposalKey = (id: string) => `proposal:${id}`;
    const postProposal = async (thread: Thread, changes: ProposedChange[]) => {
        const value = randomUUID();
        await state.set(proposalKey(value), changes, PROPOSAL_MS);
        const text = proposalText(changes, card);
        await thread.post(
            Card({
                title: titleOf(changes),
                children: [
                    ...(text ? [CardText(text)] : []),
                    Actions([
                        Button({
                            id: 'confirm',
                            label:
                                changes.length > 1
                                    ? `Confirm all ${changes.length}`
                                    : 'Confirm',
                            style: 'primary',
                            value,
                        }),
                        Button({ id: 'cancel', label: 'Cancel', value }),
                    ]),
                ],
            }),
        );
    };

    const post = async (thread: Thread, message: OutgoingChatMessage) => {
        switch (message.kind) {
            case 'text': {
                const text = line.clean?.(message.text) ?? message.text;
                for (const markdown of splitMessage(text, line.messageLimit)) {
                    await thread.post({ markdown });
                }
                return;
            }
            case 'link':
                await thread.post(
                    Card({
                        children: [
                            CardText(
                                card.value?.(message.text) ?? message.text,
                            ),
                            Actions([
                                LinkButton({
                                    label: message.label,
                                    url: message.url,
                                }),
                            ]),
                        ],
                    }),
                );
                return;
            case 'proposal':
                for (const changes of cardsOf(message.changes, card)) {
                    await postProposal(thread, changes);
                }
        }
    };

    /** The notice a message is about: the one it answers. */
    const noticeOf = async (thread: Thread, message: Message) => {
        try {
            const position = await line.answers(thread.id, message);
            if (position) {
                return await connections.notice(app.platform, position);
            }
            // In a direct message people just write under it.
            return thread.isDM
                ? await connections.latestNotice(
                      app.platform,
                      line.channelOf(thread.id),
                  )
                : undefined;
        } catch (error) {
            // Answered all the same, without knowing what it is about.
            logger.warn({
                message: `Could not look for the notice a ${app.name} message answers`,
                context: CONTEXT,
                error,
                metadata: { threadId: thread.id },
            });
            return undefined;
        }
    };

    const answerMessage = async (
        thread: Thread,
        message: Message,
        notice: PostedNotice | undefined,
    ) => {
        const from = identityOf(message.author, thread.id, notice?.workspaceId);
        // Bound: a shutdown calls it from outside this conversation, where
        // the SDK no longer knows which workspace it is in.
        const giveUp = AsyncResource.bind(() => thread.post(INTERRUPTED));
        answering.add(giveUp);
        const typing = setInterval(
            () => void thread.startTyping().catch(() => undefined),
            TYPING_MS,
        );
        try {
            await thread.startTyping().catch(() => undefined);
            if (!from) {
                await thread.post(
                    `Mention me in a channel of your ${app.workspaceNoun}.`,
                );
                return;
            }
            const replies = await conversation.reply({
                from,
                threadId: thread.id,
                channelId: line.channelOf(thread.id),
                text: message.text.replace(line.mention, '').trim(),
                notice: thread.isDM && isOld(notice) ? undefined : notice,
            });
            for (const reply of replies) await post(thread, reply);
        } catch (error) {
            logger.error({
                message: `Could not answer a ${app.name} message`,
                context: CONTEXT,
                error,
                metadata: {
                    workspaceId: from?.workspaceId,
                    threadId: thread.id,
                },
            });
            await thread.post(SORRY).catch(() => undefined);
        } finally {
            clearInterval(typing);
            answering.delete(giveUp);
        }
    };

    // Whoever mentioned Kody in a thread keeps talking to it without the
    // mention; the others there may be talking to each other. Under a notice
    // the first to write is answering Kody, unless they call someone else.
    type ThreadState = { talking?: string[] };
    const takesPart = async (
        thread: Thread,
        message: Message,
        underNotice: boolean,
    ) => {
        const { userId } = message.author;
        const { talking = [] } = ((await thread.state) ?? {}) as ThreadState;
        if (talking.includes(userId)) return true;
        const answersKody =
            underNotice && !talking.length && !/<@/.test(message.text);
        if (!message.isMention && !thread.isDM && !answersKody) return false;
        await thread.subscribe();
        await thread.setState({ talking: [...talking, userId] });
        return true;
    };
    // A person waits for their own answers, never for someone else's.
    const onMessage = async (thread: Thread, message: Message) => {
        // Two bots would answer each other forever.
        if (message.author.isBot === true) return;
        await inOrder(`${thread.id}:${message.author.userId}`, async () => {
            const notice = await noticeOf(thread, message);
            const answers = await inOrder(thread.id, () =>
                takesPart(thread, message, Boolean(notice)),
            );
            if (answers) await answerMessage(thread, message, notice);
        }).catch((error: Error) =>
            logger.error({
                message: `Could not read a ${app.name} message`,
                context: CONTEXT,
                error,
                metadata: { threadId: thread.id },
            }),
        );
    };
    chat.onNewMention(onMessage);
    chat.onDirectMessage(onMessage);
    chat.onSubscribedMessage(onMessage);
    // Everything else said where Kody is: read only under one of its notices.
    chat.onNewMessage(/^/, async (thread, message) => {
        if (await noticeOf(thread, message)) await onMessage(thread, message);
    });

    const answerClick = async (event: ActionEvent) => {
        try {
            const from = identityOf(event.user, event.threadId);
            const key = proposalKey(event.value ?? '');
            const changes = await state.get<ProposedChange[] | 'answered'>(key);
            // The second of two clicks: the card already says how it ended.
            if (!from || changes === 'answered') return;
            const outcome = await conversation.answer({
                from,
                changes: changes ?? [],
                answer: event.actionId === 'confirm' ? 'confirm' : 'cancel',
            });
            if ('text' in outcome) {
                await event.thread?.post(outcome.text);
                return;
            }
            await state.set(key, 'answered', PROPOSAL_MS);
            // Replaces the buttons, so nobody answers it again.
            await adapter.editMessage(
                event.threadId,
                event.messageId,
                Card({
                    title: titleOf(outcome.changes),
                    children: [
                        CardText(
                            outcomeText(outcome.changes, outcome.by, card),
                        ),
                    ],
                }),
            );
        } catch (error) {
            logger.error({
                message: `Could not handle a click in ${app.name}`,
                context: CONTEXT,
                error,
                metadata: { threadId: event.threadId, actionId: event.value },
            });
            await event.thread?.post(SORRY).catch(() => undefined);
        }
    };
    chat.onAction(['confirm', 'cancel'], (event) =>
        inOrder(event.messageId, () => answerClick(event)),
    );

    // Removed on the platform's side: the settings must not say otherwise.
    chat.onUninstalled(({ conversationId }) =>
        connections.removedFrom(app.platform, conversationId),
    );

    return {
        /** Tells whoever is still waiting that no answer will come. */
        async giveUp(): Promise<void> {
            await Promise.allSettled([...answering].map((tell) => tell()));
        },
        /** Resolves when the connection ends. */
        async listen(signal: AbortSignal): Promise<void> {
            await chat.initialize();
            const cleanup = setInterval(
                () =>
                    void state.cleanup().catch((error: Error) =>
                        logger.warn({
                            message: 'Could not clean up old chat threads',
                            context: CONTEXT,
                            error,
                        }),
                    ),
                EXPIRED_STATE_MS,
            );
            try {
                await line.listen(signal);
            } finally {
                clearInterval(cleanup);
            }
        },
    };
}

const isOld = (notice: PostedNotice | undefined) =>
    !notice?.createdAt ||
    Date.now() - notice.createdAt.getTime() > ANSWERED_WITHIN_MS;

/** The SDK logs what people write at `info`: only its problems pass. */
function onlyProblems(logger: AppLogger, app: ChatApp): Logger {
    const problem =
        (level: 'warn' | 'error') =>
        (message: string, details?: unknown): void => {
            const { error, ...rest } = (details ?? {}) as {
                status?: number;
                error?: unknown;
            };
            if (app.ignores?.(message, rest)) return;
            logger[level]({
                message: `${app.name}: ${message}`,
                context: CONTEXT,
                error:
                    error === undefined || error instanceof Error
                        ? (error as Error | undefined)
                        : new Error(String(error)),
            });
        };
    const quiet: Logger = {
        debug: () => undefined,
        info: () => undefined,
        warn: problem('warn'),
        error: problem('error'),
        child: () => quiet,
    };
    return quiet;
}
