import {
    BeforeApplicationShutdown,
    Injectable,
    OnApplicationBootstrap,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { createLogger } from '@libs/core/log/logger';
import { DistributedLockService } from '@libs/core/workflow/infrastructure/distributed-lock.service';

import type { ChatApp } from './chat-app';
import { ChatApps } from './chat-apps';
import { openChat } from './chat-bridge';
import { ChatConnectionsService } from './chat-connections.service';
import { ChatConversationService } from './chat-conversation.service';

/** How often an API without the connection checks whether it is free. */
const TAKEOVER_MS = 3_000;
/** Wait after a connection that did not last: a bad token, Slack down. */
const RETRY_MS = 60_000;
/** Answers still being written get this long to finish on shutdown. */
const DRAIN_MS = 20_000;

/**
 * Keeps Kody online in every chat platform this install has set up. Kody
 * connects out to them, so nothing of the install has to be reachable from
 * outside. One API holds the connection to a platform at a time; when it
 * stops, another one takes it.
 *
 * With no platform set up nothing runs, and the SDK is not even loaded.
 */
@Injectable()
export class ChatGatewayService
    implements OnApplicationBootstrap, BeforeApplicationShutdown
{
    private readonly logger = createLogger(ChatGatewayService.name);
    private readonly stopping = new AbortController();
    /** Conversations being answered now. */
    private readonly answering = new Set<Promise<unknown>>();
    private readonly chats = new Map<
        string,
        Awaited<ReturnType<typeof openChat>>
    >();
    private running: Promise<void>[] = [];

    constructor(
        private readonly apps: ChatApps,
        private readonly locks: DistributedLockService,
        private readonly conversation: ChatConversationService,
        private readonly connections: ChatConnectionsService,
        @InjectDataSource()
        private readonly dataSource: DataSource,
    ) {}

    onApplicationBootstrap(): void {
        this.running = this.apps.configured().map((app) => this.run(app));
    }

    /**
     * While the API still serves: the answers being written call it. The
     * connections go first, so another API takes them without waiting.
     */
    async beforeApplicationShutdown(): Promise<void> {
        this.stopping.abort();
        await Promise.all(this.running);
        await Promise.race([
            Promise.allSettled([...this.answering]),
            pause(DRAIN_MS),
        ]);
        await Promise.all(
            [...this.chats.values()].map((chat) => chat.giveUp()),
        );
    }

    private async run(app: ChatApp): Promise<void> {
        const { signal } = this.stopping;
        while (!signal.aborted) {
            let wait = TAKEOVER_MS;
            try {
                const lock = await this.locks.acquire(
                    `chat-channels:${app.platform}`,
                );
                if (lock) {
                    try {
                        await this.stayConnected(app, () => lock.isLost());
                        wait = lock.isLost() ? TAKEOVER_MS : RETRY_MS;
                    } finally {
                        await lock.release().catch(() => undefined);
                    }
                }
            } catch (error) {
                wait = RETRY_MS;
                this.logger.error({
                    message: `Kody is offline in ${app.name}: could not connect`,
                    context: ChatGatewayService.name,
                    error,
                });
            }
            await pause(wait, signal);
        }
    }

    /** Resolves when the connection ends, for whatever reason. */
    private async stayConnected(
        app: ChatApp,
        lostLock: () => boolean,
    ): Promise<void> {
        const end = new AbortController();
        const stop = () => end.abort();
        this.stopping.signal.addEventListener('abort', stop, { once: true });
        const watch = setInterval(() => lostLock() && stop(), 1_000);
        try {
            const chat = await openChat({
                app,
                conversation: this.conversation,
                connections: this.connections,
                // The pool TypeORM already has open.
                pool: (this.dataSource.driver as unknown as { master: unknown })
                    .master,
                logger: this.logger,
                track: (work) => {
                    this.answering.add(work);
                    void work.finally(() => this.answering.delete(work));
                },
            });
            if (end.signal.aborted) return;
            this.logger.log({
                message: `Connecting Kody to ${app.name}`,
                context: ChatGatewayService.name,
            });
            this.chats.set(app.platform, chat);
            await chat.listen(end.signal);
        } finally {
            clearInterval(watch);
            this.stopping.signal.removeEventListener('abort', stop);
        }
    }
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        const done = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', done);
            resolve();
        };
        const timer = setTimeout(done, ms);
        timer.unref?.();
        signal?.addEventListener('abort', done, { once: true });
    });
}
