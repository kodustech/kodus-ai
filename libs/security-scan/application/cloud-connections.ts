import { NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { newIdentity, assertion, type Identity } from './cloud-identity';
import { guidedConfig, onboarding } from './cloud-onboarding';
import { randomUUID } from 'node:crypto';
import {
    BadRequestException,
    ForbiddenException,
    Injectable,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';
import {
    cloudConfig,
    type CloudConnection,
    type CloudConfig,
} from '../domain/cloud-connection';
import { checkProfile } from '../domain/cloud-profile';
import type { ScanRepositoryKey } from '../infrastructure/security-scan.repository';
import { readStorage } from './cloud-read';

type Scope = { organizationId?: string; teamId?: string };
type Binding = {
    organizationId: string;
    teamId: string;
    repositoryId: string;
    platform: string;
    host: string;
};
type Entry = Binding & {
    id: string;
    externalId: string;
    config: CloudConfig;
    identity?: Identity;
    verified?: boolean;
};
function bind(org: Scope, repo: ScanRepositoryKey): Binding {
    if (
        !org.organizationId ||
        !org.teamId ||
        !repo.host ||
        !repo.id ||
        !repo.platform
    )
        throw new ForbiddenException();
    return {
        organizationId: org.organizationId,
        teamId: org.teamId,
        repositoryId: repo.id,
        platform: repo.platform,
        host: repo.host,
    };
}
const unavailable = () =>
    new ForbiddenException('Cloud connection unavailable for this repository.');
@Injectable()
export class CloudConnections {
    constructor(@InjectConnection() private readonly connection: Connection) {}
    private get entries() {
        return this.connection.collection<Entry>('deep_scan_cloud_connections');
    }
    async list(org: Scope, repo: ScanRepositoryKey) {
        const entries = await this.entries.find(bind(org, repo)).toArray();
        return entries.map(({ id, config, identity, verified }) => ({
            ...(identity ? { verified: !!verified } : {}),
            id,
            name: config.name,
            provider: config.provider,
            count: config.buckets.length,
        }));
    }
    async prepare(org: Scope, repo: ScanRepositoryKey, input: unknown) {
        const binding = bind(org, repo);
        const id = 'c_' + randomUUID().replaceAll('-', '');
        let config: CloudConfig;
        try {
            config = guidedConfig(input, id);
            if (new Set(config.buckets).size !== config.buckets.length)
                throw Error();
        } catch {
            throw new BadRequestException(
                'Check the account details and enter distinct storage names.',
            );
        }
        const identity = await newIdentity(id);
        const setup = await onboarding(id, identity.issuer, config);
        await this.entries.insertOne({
            ...binding,
            id,
            config,
            identity,
            externalId: randomUUID(),
            verified: false,
        });
        return setup;
    }
    async publicIdentity(id: string) {
        if (!/^c_[a-f0-9]{32}$/.test(id)) throw new NotFoundException();
        const entry = await this.entries.findOne(
            { id },
            { projection: { 'identity.issuer': 1, 'identity.jwk': 1 } },
        );
        if (!entry?.identity) throw new NotFoundException();
        const { issuer, jwk } = entry.identity;
        return { issuer, jwk };
    }
    async connect(org: Scope, repo: ScanRepositoryKey, config: unknown) {
        const parsed = cloudConfig.safeParse(config);
        if (
            !parsed.success ||
            new Set(parsed.data.buckets).size !== parsed.data.buckets.length
        )
            throw new BadRequestException(
                'Check provider settings and distinct storage names.',
            );
        const entry = {
            ...bind(org, repo),
            config: parsed.data,
            id: 'c_' + randomUUID().replaceAll('-', ''),
            externalId: randomUUID(),
        };
        await this.entries.insertOne(entry);
        return {
            id: entry.id,
            externalId:
                entry.config.provider === 'aws' ? entry.externalId : undefined,
        };
    }
    async disconnect(org: Scope, repo: ScanRepositoryKey, id: string) {
        const result = await this.entries.deleteOne({ ...bind(org, repo), id });
        if (!result.deletedCount) throw unavailable();
        return { removed: true };
    }
    private async lookup(org: Scope, repo: ScanRepositoryKey, id: string) {
        const entry = await this.entries.findOne({ ...bind(org, repo), id });
        if (!entry) throw unavailable();
        return entry;
    }
    private profile(entry: Entry): CloudConnection {
        const { identity, id, config, externalId } = entry;
        return {
            ...config,
            id,
            externalId,
            ...(identity && {
                issueAssertion: () => assertion(id, identity, config),
            }),
        };
    }
    async resolve(org: Scope, repo: ScanRepositoryKey, id: string) {
        const entry = await this.lookup(org, repo, id);
        if (entry.identity && !entry.verified)
            throw new ForbiddenException(
                'Verify the cloud connection in Plugins first.',
            );
        return this.profile(entry);
    }
    async setup(org: Scope, repo: ScanRepositoryKey, id: string) {
        const { identity, config, externalId } = await this.lookup(
            org,
            repo,
            id,
        );
        if (identity) return onboarding(id, identity.issuer, config);
        return {
            id,
            externalId: config.provider === 'aws' ? externalId : undefined,
        };
    }
    async test(
        org: Scope,
        repo: ScanRepositoryKey,
        id: string,
        clientId?: string,
    ) {
        const entry = await this.lookup(org, repo, id);
        const { config, identity } = entry;
        if (identity && config.provider === 'azure' && !entry.verified) {
            if (!z.string().uuid().safeParse(clientId).success)
                throw new BadRequestException(
                    'Enter the client ID from the Azure deployment outputs.',
                );
            config.clientId = clientId;
        }
        const values = await readStorage(this.profile(entry));
        const observed = [...values.values()].filter(
            (v) => v !== 'unknown',
        ).length;
        if (identity && !entry.verified && observed === config.buckets.length) {
            const result = await this.entries.updateOne(
                { ...bind(org, repo), id, verified: false },
                { $set: { verified: true, config } },
            );
            if (!result.matchedCount) throw unavailable();
        }
        return { observed, total: config.buckets.length };
    }
}

export async function resolveCloud(
    name: string | undefined,
    org: Scope,
    repo: ScanRepositoryKey,
    user: string | undefined,
    store?: CloudConnections,
): Promise<CloudConnection[]> {
    if (
        name?.startsWith('c_') &&
        /^c_[a-f0-9]{32}(,c_[a-f0-9]{32}){0,2}$/.test(name)
    ) {
        const ids = name.split(',');
        if (!user || !store || new Set(ids).size !== ids.length)
            throw unavailable();
        return Promise.all(ids.map((id) => store.resolve(org, repo, id)));
    }
    const legacy = checkProfile(name, org, repo, user);
    return legacy ? [{ ...legacy, id: 'legacy', provider: 'aws' }] : [];
}
