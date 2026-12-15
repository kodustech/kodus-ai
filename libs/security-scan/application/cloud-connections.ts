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
type Entry = Binding & { id: string; externalId: string; config: CloudConfig };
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
        return entries.map(({ id, config }) => ({
            id,
            name: config.name,
            provider: config.provider,
            count: config.buckets.length,
        }));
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
    async resolve(
        org: Scope,
        repo: ScanRepositoryKey,
        id: string,
    ): Promise<CloudConnection> {
        const entry = await this.entries.findOne({ ...bind(org, repo), id });
        if (!entry) throw unavailable();
        return { ...entry.config, id: entry.id, externalId: entry.externalId };
    }
    async setup(org: Scope, repo: ScanRepositoryKey, id: string) {
        const p = await this.resolve(org, repo, id);
        return {
            id: p.id,
            externalId: p.provider === 'aws' ? p.externalId : undefined,
        };
    }
    async test(org: Scope, repo: ScanRepositoryKey, id: string) {
        const p = await this.resolve(org, repo, id);
        const values = await readStorage(p);
        return {
            observed: [...values.values()].filter((v) => v !== 'unknown')
                .length,
            total: values.size,
        };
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
