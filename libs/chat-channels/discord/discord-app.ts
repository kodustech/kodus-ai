import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { DiscordApi } from './discord-api';

/** The Discord application this install uses, from its settings. */
@Injectable()
export class DiscordApp {
    readonly botToken?: string;
    readonly clientSecret?: string;
    /** Undefined while the install has no bot. */
    readonly api?: DiscordApi;

    constructor(private readonly config: ConfigService) {
        this.botToken = this.read('DISCORD_BOT_TOKEN');
        this.clientSecret = this.read('DISCORD_CLIENT_SECRET');
        if (this.botToken) this.api = new DiscordApi(this.botToken);
    }

    /** Whether people can connect Discord from Kodus. */
    get available(): boolean {
        return Boolean(this.api && this.clientSecret);
    }

    /** An address of the web app. */
    webUrl(path: string): string {
        // Self-hosted installs set NEXTAUTH_URL, cloud sets API_FRONTEND_URL.
        const address =
            this.read('API_FRONTEND_URL') || this.read('NEXTAUTH_URL');
        if (!address) {
            throw new Error(
                'Neither API_FRONTEND_URL nor NEXTAUTH_URL is configured: one is needed to connect Discord.',
            );
        }
        return new URL(path, address).toString();
    }

    /** Where Discord sends people back: registered in its portal as is. */
    get redirectUri(): string {
        return this.webUrl('/chat/discord');
    }

    private read(name: string): string | undefined {
        return this.config.get<string>(name)?.trim() || undefined;
    }
}
