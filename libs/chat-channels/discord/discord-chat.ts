import { randomUUID } from 'node:crypto';

import type { ActionEvent, Author, Logger, Message, Thread } from 'chat';

import { Agent } from 'undici';

import type { createLogger } from '@libs/core/log/logger';

import type {
    ChatIdentity,
    OutgoingChatMessage,
    ProposedChange,
} from '../chat-channels.types';
import { titleOf } from '../proposal-text';
import type { ChatConversationService } from '../chat-conversation.service';
import type { DiscordApi } from './discord-api';
import {
    cardsOf,
    outcomeText,
    proposalText,
    splitMessage,
} from './discord-text';

type AppLogger = ReturnType<typeof createLogger>;

const CONTEXT = 'DiscordChat';
/** Discord shows "typing" for 10 s at a time. */
const TYPING_MS = 8_000;
/** The longest a timer can wait: the connection ends by the signal. */
const FOREVER_MS = 2 ** 31 - 1;
/** Longer than a change waits: the answer says it expired. */
const PROPOSAL_MS = 24 * 60 * 60 * 1000;
const EXPIRED_STATE_MS = 60 * 60 * 1000;
/** Where a direct message comes from, instead of a server. */
const NO_SERVER = '@me';

const SORRY =
    'Something went wrong on my side and I could not answer. Try again in a moment.';

export interface DiscordChatOptions {
    token: string;
    api: DiscordApi;
    conversation: ChatConversationService;
    /** The Postgres pool the SDK keeps its threads in. */
    pool: unknown;
    logger: AppLogger;
    /** Told of each answer being written, so a shutdown can wait for it. */
    track: (work: Promise<unknown>) => void;
}

/**
 * Discord through the chat SDK: the only file that knows it. It turns what
 * arrives into a ChatConversationService call and draws what comes back.
 */
export async function openDiscordChat(options: DiscordChatOptions) {
    const { api, conversation, logger, token, track } = options;
    const sdk = await loadSdk();
    const { Actions, Button, Card, CardText, Chat, LinkButton } = sdk.chat;
    const applicationId = await api.applicationId();
    const sdkLogger = onlyProblems(logger);

    const discord = sdk.discord.createDiscordAdapter({
        applicationId,
        botToken: token,
        // Nothing arrives by HTTP: clicks and messages use the connection.
        webhookVerifier: () => false,
        // Cards made only of components, so an edit replaces the buttons too.
        contentFormat: 'componentsv2' as never,
        logger: sdkLogger,
    });
    const state = sdk.state.createPostgresState({
        client: options.pool as never,
        keyPrefix: 'kody',
        // The migration creates its tables.
        autoCreateSchema: false,
        logger: sdkLogger,
    });
    const chat = new Chat({
        userName: 'kody',
        adapters: { discord },
        state,
        // Every message is answered; `inOrder` keeps a thread's in sequence.
        concurrency: 'concurrent',
        logger: sdkLogger,
    });

    const mention = new RegExp(`<@[!&]?${applicationId}>`, 'g');
    const threads = new Map<string, Promise<unknown>>();
    /** One thing at a time in a thread, in the order it arrived. */
    const inOrder = (threadId: string, work: () => Promise<void>) => {
        const turn = (threads.get(threadId) ?? Promise.resolve()).then(work);
        const settled = turn
            .catch(() => undefined)
            .then(() => {
                if (threads.get(threadId) === settled) threads.delete(threadId);
            });
        threads.set(threadId, settled);
        track(settled);
        return settled;
    };

    const identityOf = (author: Author, threadId: string): ChatIdentity => ({
        platform: 'discord',
        workspaceId: discord.decodeThreadId(threadId).guildId,
        userId: author.userId,
        userName: author.fullName || author.userName,
    });

    // A button carries 100 characters at most, so it carries a key to them.
    const proposalKey = (id: string) => `proposal:${id}`;
    const postProposal = async (thread: Thread, changes: ProposedChange[]) => {
        const value = randomUUID();
        await state.set(proposalKey(value), changes, PROPOSAL_MS);
        const text = proposalText(changes);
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
            case 'text':
                for (const markdown of splitMessage(message.text)) {
                    await thread.post({ markdown });
                }
                return;
            case 'link':
                await thread.post(
                    Card({
                        children: [
                            CardText(message.text),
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
                for (const changes of cardsOf(message.changes)) {
                    await postProposal(thread, changes);
                }
        }
    };

    const answerMessage = async (thread: Thread, message: Message) => {
        const from = identityOf(message.author, thread.id);
        const typing = setInterval(
            () => void thread.startTyping().catch(() => undefined),
            TYPING_MS,
        );
        try {
            await thread.startTyping().catch(() => undefined);
            if (from.workspaceId === NO_SERVER) {
                await thread.post('Mention me in a channel of your server.');
                return;
            }
            const replies = await conversation.reply({
                from,
                threadId: thread.id,
                text: message.text.replace(mention, '').trim(),
            });
            for (const reply of replies) await post(thread, reply);
        } catch (error) {
            logger.error({
                message: 'Could not answer a Discord message',
                context: CONTEXT,
                error,
                metadata: { serverId: from.workspaceId, threadId: thread.id },
            });
            await thread.post(SORRY).catch(() => undefined);
        } finally {
            clearInterval(typing);
        }
    };

    // Whoever mentioned Kody in a thread keeps talking to it without the
    // mention; the others there may be talking to each other.
    type ThreadState = { talking?: string[] };
    const onMessage = async (thread: Thread, message: Message) =>
        inOrder(thread.id, async () => {
            const { talking = [] } = ((await thread.state) ??
                {}) as ThreadState;
            const known = talking.includes(message.author.userId);
            const direct = message.isMention || thread.isDM;
            if (!known && !direct) return;
            if (!known) {
                await thread.subscribe();
                await thread.setState({
                    talking: [...talking, message.author.userId],
                });
            }
            await answerMessage(thread, message);
        });
    chat.onNewMention(onMessage);
    chat.onDirectMessage(onMessage);
    chat.onSubscribedMessage(onMessage);

    const answerClick = async (event: ActionEvent) => {
        try {
            const outcome = await conversation.answer({
                from: identityOf(event.user, event.threadId),
                changes:
                    (await state.get<ProposedChange[]>(
                        proposalKey(event.value ?? ''),
                    )) ?? [],
                answer: event.actionId === 'confirm' ? 'confirm' : 'cancel',
            });
            if ('text' in outcome) {
                await event.thread?.post(outcome.text);
                return;
            }
            // Replaces the buttons, so nobody answers it again.
            await discord.editMessage(
                event.threadId,
                event.messageId,
                Card({
                    title: titleOf(outcome.changes),
                    children: [
                        CardText(outcomeText(outcome.changes, outcome.by)),
                    ],
                }),
            );
        } catch (error) {
            logger.error({
                message: 'Could not handle a click in Discord',
                context: CONTEXT,
                error,
                metadata: { threadId: event.threadId, actionId: event.value },
            });
            await event.thread?.post(SORRY).catch(() => undefined);
        }
    };
    chat.onAction(['confirm', 'cancel'], (event) =>
        inOrder(event.threadId, () => answerClick(event)),
    );

    return {
        /** Resolves when the connection ends. */
        async listen(signal: AbortSignal): Promise<void> {
            await chat.initialize();
            const cleanup = setInterval(
                () =>
                    void state.cleanup().catch((error: Error) =>
                        logger.warn({
                            message: 'Could not clean up old Discord threads',
                            context: CONTEXT,
                            error,
                        }),
                    ),
                EXPIRED_STATE_MS,
            );
            try {
                let connection: Promise<unknown> = Promise.resolve();
                await discord.startGatewayListener(
                    { waitUntil: (work) => (connection = work) },
                    FOREVER_MS,
                    signal,
                );
                await connection;
            } finally {
                clearInterval(cleanup);
            }
        },
    };
}

/** ESM only, so loaded when used (see `externals` in webpack.config.js). */
async function loadSdk() {
    const [{ DefaultRestOptions }, chat, discord, state] = await Promise.all([
        import('discord.js'),
        import('chat'),
        import('@chat-adapter/discord'),
        import('@chat-adapter/state-pg'),
    ]);
    // discord.js was made for an undici that speaks HTTP/1.1. The version this
    // repo pins also speaks HTTP/2, whose headers discord.js cannot read.
    Object.assign(DefaultRestOptions, {
        agent: new Agent({ allowH2: false }),
    });
    return { chat, discord, state };
}

/** The SDK logs what people write at `info`: only its problems pass. */
function onlyProblems(logger: AppLogger): Logger {
    const problem =
        (level: 'warn' | 'error') =>
        (message: string, details?: unknown): void =>
            logger[level]({
                message: `Discord: ${message}`,
                context: CONTEXT,
                error: (details as { error?: Error } | undefined)?.error,
            });
    const quiet: Logger = {
        debug: () => undefined,
        info: () => undefined,
        warn: problem('warn'),
        error: problem('error'),
        child: () => quiet,
    };
    return quiet;
}
