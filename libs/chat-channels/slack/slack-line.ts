import type { Logger } from 'chat';

import type { ChatLine, ChatWorkspace } from '../chat-app';

/** The longest a timer can wait: the connection ends by the signal. */
const FOREVER_MS = 2 ** 31 - 1;
/** A connection that is still being opened when it has to end. */
const CLOSING_MS = 5_000;

/** Joins what it is put between, so Slack and the SDK do not see a pair. */
const JOINER = '\u2060';

interface SlackLineOptions {
    appToken: string;
    logger: Logger;
    /** For one workspace. */
    botToken?: string;
    workspaceId?: string;
    /** For several, each with its own token. */
    clientId?: string;
    clientSecret?: string;
    connected?(workspaceId: string): Promise<ChatWorkspace | undefined>;
}

/** The connection the install opens to Slack (Socket Mode). */
export async function openSlack(options: SlackLineOptions): Promise<ChatLine> {
    // ESM only, so loaded when used (see `externals` in webpack.config.js).
    const sdk = await import('@chat-adapter/slack');
    const { appToken, logger } = options;
    const slack = sdk.createSlackAdapter({
        appToken,
        logger,
        // Nothing arrives by HTTP: clicks and messages use the connection.
        webhookVerifier: () => false,
        userName: 'Kody',
        // Nothing reads the preview of a link someone sends.
        unfurlWaitMs: 0,
        ...(options.botToken
            ? { botToken: options.botToken }
            : {
                  clientId: options.clientId,
                  clientSecret: options.clientSecret,
                  installationProvider: {
                      getInstallation: async (workspaceId: string) => {
                          const workspace =
                              await options.connected(workspaceId);
                          return workspace?.credential
                              ? {
                                    botToken: workspace.credential,
                                    botUserId: workspace.kodyId,
                                }
                              : null;
                      },
                  },
              }),
    });
    // Slack's ids do not say the workspace: the SDK keeps the one it resolved
    // the token for around what it is handling.
    const { requestContext } = slack as unknown as {
        requestContext: { getStore(): { installationId?: string } | undefined };
    };

    return {
        adapter: slack,
        // Slack refuses above 12000 characters.
        messageLimit: 11_000,
        card: { limit: 2900, value: plain },
        mention: /^\s*@kody\b/i,
        workspaceOf: () =>
            options.botToken
                ? options.workspaceId
                : requestContext.getStore()?.installationId,
        // slack:<channel>:<thread>
        channelOf: (threadId) => threadId.split(':')[1],
        async answers(_, message) {
            const { channel, thread_ts, ts } = message.raw as {
                channel?: string;
                thread_ts?: string;
                ts?: string;
            };
            return channel && thread_ts && thread_ts !== ts
                ? { channelId: channel, messageId: thread_ts }
                : undefined;
        },
        // <!channel>, <!here>: a reply never calls everyone.
        clean: (text) => text.replaceAll('<!', `<${JOINER}!`),
        async listen(signal) {
            let connection: Promise<unknown> = Promise.resolve();
            await slack.startSocketModeListener(
                { waitUntil: (work) => (connection = work) },
                FOREVER_MS,
                signal,
            );
            // It only looks at the signal once connected, and keeps trying
            // while Slack does not answer.
            await Promise.race([connection, endOf(signal)]);
        },
    };
}

/** As written: Slack reads `<`, `&` and the SDK reads `**` everywhere. */
export const plain = (value: string): string =>
    value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('**', `*${JOINER}*`);

const endOf = (signal: AbortSignal) =>
    new Promise<void>((resolve) => {
        const end = () => setTimeout(resolve, CLOSING_MS).unref();
        if (signal.aborted) end();
        else signal.addEventListener('abort', end, { once: true });
    });
