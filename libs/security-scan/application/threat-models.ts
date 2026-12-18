import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';
import {
    MAX_AREAS,
    teamMarkInput,
    type SeenArea,
    type TeamMark,
    type ThreatArea,
} from '../domain/threat-model';
import type { ScanRepositoryKey } from '../infrastructure/security-scan.repository';

type Entry = {
    organizationId: string;
    repository: ScanRepositoryKey;
    path: string;
    seen?: Omit<SeenArea, 'path'> & { at: Date };
    notSeen?: true;
    team?: TeamMark & { by?: string; at: Date };
};

/**
 * A repository's threat model (see threat-model.ts), one entry per area,
 * kept apart from the scans: a scan writes only what its map saw, the team
 * only its marks, so neither overwrites the other.
 */
@Injectable()
export class ThreatModels {
    constructor(@InjectConnection() private readonly connection: Connection) {}
    private get entries() {
        return this.connection.collection<Entry>('deep_scan_threat_models');
    }
    private index?: Promise<unknown>;
    private ensureIndex() {
        this.index ??= this.entries
            .createIndex(
                {
                    'organizationId': 1,
                    'repository.platform': 1,
                    'repository.host': 1,
                    'repository.id': 1,
                    'path': 1,
                },
                { unique: true },
            )
            .catch(() => (this.index = undefined));
        return this.index;
    }
    private filter(organizationId: string, repository: ScanRepositoryKey) {
        if (!organizationId) throw new BadRequestException();
        return {
            organizationId,
            'repository.platform': repository.platform,
            'repository.host': repository.host,
            'repository.id': repository.id,
        };
    }
    private owner(organizationId: string, repository: ScanRepositoryKey) {
        return {
            organizationId,
            repository: {
                platform: repository.platform,
                host: repository.host,
                id: repository.id,
            },
        };
    }

    async list(
        organizationId: string,
        repository: ScanRepositoryKey,
    ): Promise<ThreatArea[]> {
        const found = await this.entries
            .find(this.filter(organizationId, repository))
            .limit(MAX_AREAS * 2)
            .toArray();
        return found
            .map(({ path, seen, notSeen, team }) => ({
                path,
                ...(seen
                    ? { seen: { ...seen, at: seen.at.toISOString() } }
                    : {}),
                ...(notSeen ? { notSeen } : {}),
                ...(team
                    ? { team: { ...team, at: team.at.toISOString() } }
                    : {}),
            }))
            .sort(
                (a, b) =>
                    Number(!!b.team) - Number(!!a.team) ||
                    (b.seen?.entryPoints ?? -1) - (a.seen?.entryPoints ?? -1) ||
                    a.path.localeCompare(b.path),
            );
    }

    /**
     * What a scan's map saw. Team marks stay as they are. When the map was
     * complete, an area it no longer sees is flagged, never deleted; a map
     * with holes flags nothing.
     */
    async recordSeen(
        organizationId: string,
        repository: ScanRepositoryKey,
        areas: SeenArea[],
        complete: boolean,
    ) {
        const filter = this.filter(organizationId, repository);
        await this.ensureIndex();
        const at = new Date();
        const kept = areas.slice(0, MAX_AREAS);
        if (kept.length)
            await this.entries.bulkWrite(
                kept.map(({ path, ...seen }) => ({
                    updateOne: {
                        filter: { ...filter, path },
                        update: {
                            $set: {
                                ...this.owner(organizationId, repository),
                                path,
                                seen: { ...seen, at },
                            },
                            $unset: { notSeen: '' },
                        },
                        upsert: true,
                    },
                })),
                { ordered: false },
            );
        if (complete)
            await this.entries.updateMany(
                {
                    ...filter,
                    seen: { $exists: true },
                    path: { $nin: kept.map((a) => a.path) },
                },
                { $set: { notSeen: true } },
            );
    }

    /** The team's marks on one area: set them, or clear them with `clear`. */
    async mark(
        organizationId: string,
        repository: ScanRepositoryKey,
        input: unknown,
        by: string | undefined,
    ) {
        const clear =
            !!input &&
            typeof input === 'object' &&
            (input as { clear?: unknown }).clear === true;
        const parsed = teamMarkInput.safeParse(
            clear ? { path: (input as { path?: unknown }).path } : input,
        );
        if (!parsed.success)
            throw new BadRequestException(
                'Choose a file or folder of the repository, and marks from the lists.',
            );
        const { path, ...mark } = parsed.data;
        const filter = { ...this.filter(organizationId, repository), path };
        if (clear) {
            // An area the team added itself goes; one the map saw stays.
            await this.entries.deleteOne({
                ...filter,
                seen: { $exists: false },
            });
            await this.entries.updateOne(filter, { $unset: { team: '' } });
            return { marked: false };
        }
        const team: Entry['team'] = {
            ...(mark.exposure ? { exposure: mark.exposure } : {}),
            ...(mark.assets?.length
                ? { assets: [...new Set(mark.assets)] }
                : {}),
            ...(mark.criticality ? { criticality: mark.criticality } : {}),
            ...(mark.note ? { note: mark.note } : {}),
            ...(by ? { by: by.slice(0, 200) } : {}),
            at: new Date(),
        };
        // A note alone says nothing a scan can use.
        if (!team.exposure && !team.assets && !team.criticality)
            throw new BadRequestException('Choose at least one mark.');
        await this.ensureIndex();
        const exists = await this.entries.countDocuments(filter);
        if (
            !exists &&
            (await this.entries.countDocuments(
                this.filter(organizationId, repository),
            )) >=
                MAX_AREAS * 2
        )
            throw new BadRequestException(
                'Too many areas on this repository: clear older marks first.',
            );
        await this.entries.updateOne(
            filter,
            {
                $set: {
                    ...this.owner(organizationId, repository),
                    path,
                    team,
                },
            },
            { upsert: true },
        );
        return { marked: true };
    }
}
