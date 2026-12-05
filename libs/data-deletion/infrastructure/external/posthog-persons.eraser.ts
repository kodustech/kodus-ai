import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import {
    ErasableUser,
    ExternalErasureResult,
    IExternalProcessorEraser,
} from '@libs/data-deletion/domain/contracts/external-eraser.contract';

import { FETCH_IMPL, FetchLike, defaultFetch, ensureOk } from './fetch-like';

const API = 'https://us.posthog.com';

/**
 * Deletes the PostHog person of each user (distinct id = user id). Needs a
 * personal API key and the project id; without them nothing is deleted and
 * PostHog is reported as retaining the data.
 */
@Injectable()
export class PostHogPersonsEraser implements IExternalProcessorEraser {
    readonly processor = 'posthog';

    private readonly fetchImpl: FetchLike;

    constructor(
        private readonly config: ConfigService,
        @Optional()
        @Inject(FETCH_IMPL)
        fetchImpl?: FetchLike,
    ) {
        this.fetchImpl = fetchImpl ?? defaultFetch;
    }

    async eraseOrganization(input: {
        organizationId: string;
        users: ErasableUser[];
    }): Promise<ExternalErasureResult> {
        let count = 0;
        for (const user of input.users) {
            const result = await this.eraseUser(user);
            if (result.status === 'not_configured') return result;
            count += result.count;
        }
        return { processor: this.processor, status: 'purged', count };
    }

    async eraseUser(user: ErasableUser): Promise<ExternalErasureResult> {
        const key = this.config.get<string>('API_POSTHOG_PERSONAL_API_KEY');
        const project = this.config.get<string>('API_POSTHOG_PROJECT_ID');
        if (!key || !project) {
            return {
                processor: this.processor,
                status: 'not_configured',
                count: 0,
            };
        }
        const headers = { Authorization: `Bearer ${key}` };
        const found = await this.fetchImpl(
            `${API}/api/projects/${project}/persons/?distinct_id=${encodeURIComponent(user.uuid)}`,
            { method: 'GET', headers },
        );
        await ensureOk(found, 'PostHog person lookup');
        const persons: Array<{ id: string }> =
            (await found.json())?.results ?? [];
        for (const person of persons) {
            const removed = await this.fetchImpl(
                `${API}/api/projects/${project}/persons/${person.id}/`,
                { method: 'DELETE', headers },
            );
            if (removed.status !== 404) {
                await ensureOk(removed, 'PostHog person delete');
            }
        }
        return {
            processor: this.processor,
            status: 'purged',
            count: persons.length,
        };
    }
}
