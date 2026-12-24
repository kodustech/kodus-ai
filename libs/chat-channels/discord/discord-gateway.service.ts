import {
    BeforeApplicationShutdown,
    Injectable,
    OnApplicationBootstrap,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { createLogger } from '@libs/core/log/logger';
import { DistributedLockService } from '@libs/core/workflow/infrastructure/distributed-lock.service';

import { ChatConversationService } from '../chat-conversation.service';
import { DiscordApi } from './discord-api';
import { openDiscordChat } from './discord-chat';

const LOCK_KEY = 'chat-channels:discord';
/** How often an API without the connection checks whether it is free. */
const TAKEOVER_MS = 3_000;
/** Wait after a connection that did not last: a bad token, Discord down. */
const RETRY_MS = 60_000;
/** Answers still being written get this long to finish on shutdown. */
const DRAIN_MS = 25_000;

/**
 * Keeps Kody online in Discord. The bot connects out to Discord, so nothing
 * of the install has to be reachable from outside. One API holds the
 * connection at a time; when it stops, another one takes it.
 *
 * Without DISCORD_BOT_TOKEN nothing runs, and the SDK is not even loaded.
 */
@Injectable()
export class DiscordGatewayService
    implements OnApplicationBootstrap, BeforeApplicationShutdown
{
    private readonly logger = createLogger(DiscordGatewayService.name);
    private readonly stopping = new AbortController();
    /** Conversations being answered now. */
    private readonly answering = new Set<Promise<unknown>>();
    private running?: Promise<void>;

    constructor(
        private readonly config: ConfigService,
        private readonly locks: DistributedLockService,
        private readonly conversation: ChatConversationService,
        @InjectDataSource()
        private readonly dataSource: DataSource,
    ) {}

    onApplicationBootstrap(): void {
        const token = this.config.get<string>('DISCORD_BOT_TOKEN')?.trim();
        if (token) this.running = this.run(token);
    }

    /**
     * While the API still serves: the answers being written call it. The
     * connection goes first, so another API takes it without waiting.
     */
    async beforeApplicationShutdown(): Promise<void> {
        this.stopping.abort();
        await this.running;
        await Promise.race([
            Promise.allSettled([...this.answering]),
            pause(DRAIN_MS),
        ]);
    }

    private async run(token: string): Promise<void> {
        const { signal } = this.stopping;
        while (!signal.aborted) {
            let wait = TAKEOVER_MS;
            try {
                const lock = await this.locks.acquire(LOCK_KEY);
                if (lock) {
                    try {
                        await this.stayConnected(token, () => lock.isLost());
                        wait = lock.isLost() ? TAKEOVER_MS : RETRY_MS;
                    } finally {
                        await lock.release().catch(() => undefined);
                    }
                }
            } catch (error) {
                wait = RETRY_MS;
                this.logger.error({
                    message: 'Kody is offline in Discord: could not connect',
                    context: DiscordGatewayService.name,
                    error,
                });
            }
            await pause(wait, signal);
        }
    }

    /** Resolves when the connection ends, for whatever reason. */
    private async stayConnected(
        token: string,
        lostLock: () => boolean,
    ): Promise<void> {
        const end = new AbortController();
        const stop = () => end.abort();
        this.stopping.signal.addEventListener('abort', stop, { once: true });
        const watch = setInterval(() => lostLock() && stop(), 1_000);
        try {
            const chat = await openDiscordChat({
                token,
                api: new DiscordApi(token),
                conversation: this.conversation,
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
                message: 'Connecting Kody to Discord',
                context: DiscordGatewayService.name,
            });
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
