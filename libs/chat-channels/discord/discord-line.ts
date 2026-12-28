import type { Logger } from 'chat';

import { Agent } from 'undici';

import type { ChatLine } from '../chat-app';
import type { DiscordApi } from './discord-api';
import { type DiscordFetch, retried } from './discord-retry';

/** The longest a timer can wait: the connection ends by the signal. */
const FOREVER_MS = 2 ** 31 - 1;
/** Where a direct message comes from, instead of a server. */
const NO_SERVER = '@me';

/** The connection the bot opens to Discord. */
export async function openDiscord(options: {
    token: string;
    api: DiscordApi;
    logger: Logger;
}): Promise<ChatLine> {
    // ESM only, so loaded when used (see `externals` in webpack.config.js).
    const [{ DefaultRestOptions }, sdk] = await Promise.all([
        import('discord.js'),
        import('@chat-adapter/discord'),
    ]);
    // discord.js was made for an undici that speaks HTTP/1.1. The version this
    // repo pins also speaks HTTP/2, whose headers discord.js cannot read.
    Object.assign(DefaultRestOptions, {
        agent: new Agent({ allowH2: false }),
    });
    const applicationId = await options.api.applicationId();
    const discord = sdk.createDiscordAdapter({
        applicationId,
        botToken: options.token,
        // Nothing arrives by HTTP: clicks and messages use the connection.
        webhookVerifier: () => false,
        // Cards made only of components, so an edit replaces the buttons too.
        contentFormat: 'componentsv2' as never,
        logger: options.logger,
    });
    const calls = discord as unknown as { discordFetch: DiscordFetch };
    calls.discordFetch = retried(calls.discordFetch.bind(discord));

    return {
        adapter: discord,
        // Discord refuses a message above 2000 characters.
        messageLimit: 1900,
        card: { limit: 3000 },
        mention: new RegExp(`<@[!&]?${applicationId}>`, 'g'),
        workspaceOf: (threadId) => {
            const { guildId } = discord.decodeThreadId(threadId);
            return guildId === NO_SERVER ? undefined : guildId;
        },
        channelOf: (threadId) => discord.decodeThreadId(threadId).channelId,
        async answers(id, message) {
            const { channelId, threadId } = discord.decodeThreadId(id);
            // Outside a thread nobody called Kody: a mention opens one.
            if (!threadId) return undefined;
            // A thread has the id of the message it hangs from. When that is
            // this very message, it may be the answer to another one.
            return threadId === message.id
                ? options.api.quotedBy({ channelId, messageId: threadId })
                : { channelId, messageId: threadId };
        },
        async listen(signal) {
            let connection: Promise<unknown> = Promise.resolve();
            await discord.startGatewayListener(
                { waitUntil: (work) => (connection = work) },
                FOREVER_MS,
                signal,
            );
            await connection;
        },
    };
}
