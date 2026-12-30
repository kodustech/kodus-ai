import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';
import { createLogger } from '@libs/core/log/logger';
import {
    areaWeight,
    MAX_AREAS,
    MAX_DEDUCED_AREAS,
    teamMarkInput,
    type DeducedArea,
    type DeducedMark,
    type TeamMark,
    type ThreatArea,
} from '../domain/threat-model';
import type { ScanRepositoryKey } from '../infrastructure/security-scan.repository';

type Entry = {
    organizationId: string;
    repository: ScanRepositoryKey;
    path: string;
    kodus?: DeducedMark & { at: Date };
    team?: TeamMark & { by?: string; at: Date };
};

/**
 * What Kodus understands about a repository (see threat-model.ts), one entry
 * per area, kept apart from the scans: a scan writes only what it deduced,
 * the team only its own version, so neither overwrites the other.
 */
@Injectable()
export class ThreatModels {
    private readonly logger = createLogger(ThreatModels.name);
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
            .catch((error) => {
                // Built again on the next write; until then nothing keeps two
                // writes of one area apart. Never the server's message: it
                // can carry stored values.
                this.logger.warn({
                    message: 'deep_scan.threat_models.index_not_built',
                    context: ThreatModels.name,
                    metadata: { code: (error as { code?: number })?.code },
                });
                this.index = undefined;
            });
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
            .find({
                ...this.filter(organizationId, repository),
                $or: [
                    { team: { $exists: true } },
                    { kodus: { $exists: true } },
                ],
            })
            .limit(MAX_AREAS * 2)
            .toArray();
        return found
            .map(({ path, kodus, team }) => ({
                path,
                ...(kodus
                    ? { kodus: { ...kodus, at: kodus.at.toISOString() } }
                    : {}),
                ...(team
                    ? { team: { ...team, at: team.at.toISOString() } }
                    : {}),
            }))
            .sort(
                (a, b) =>
                    areaWeight(b) - areaWeight(a) ||
                    a.path.localeCompare(b.path),
            );
    }

    /**
     * What a scan deduced; the team's version stays as it is. A plan that
     * read the whole repository replaces the last deduction; one that read
     * only what changed adds to it. A plan with nothing to say changes
     * nothing: the last answer is better than none.
     */
    async recordDeduced(
        organizationId: string,
        repository: ScanRepositoryKey,
        areas: DeducedArea[],
        whole: boolean,
    ) {
        if (!areas.length) return;
        const filter = this.filter(organizationId, repository);
        await this.ensureIndex();
        const at = new Date();
        const kept = areas.slice(0, MAX_DEDUCED_AREAS);
        await this.entries.bulkWrite(
            kept.map(({ path, ...kodus }) => ({
                updateOne: {
                    filter: { ...filter, path },
                    update: {
                        $set: {
                            ...this.owner(organizationId, repository),
                            path,
                            kodus: { ...kodus, at },
                        },
                    },
                    upsert: true,
                },
            })),
            { ordered: false },
        );
        if (!whole) return;
        const gone = {
            ...filter,
            kodus: { $exists: true },
            path: { $nin: kept.map((a) => a.path) },
        };
        await this.entries.deleteMany({ ...gone, team: { $exists: false } });
        await this.entries.updateMany(gone, { $unset: { kodus: '' } });
    }

    /** The team's version of one area: set it, or go back with `clear`. */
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
            // An area only the team wrote goes; one Kodus deduced goes back
            // to what Kodus says.
            await this.entries.deleteOne({
                ...filter,
                kodus: { $exists: false },
            });
            await this.entries.updateOne(filter, { $unset: { team: '' } });
            return { marked: false };
        }
        const team: Entry['team'] = mark.removed
            ? {
                  removed: true,
                  ...(by ? { by: by.slice(0, 200) } : {}),
                  at: new Date(),
              }
            : {
                  ...(mark.exposure ? { exposure: mark.exposure } : {}),
                  ...(mark.assets?.length
                      ? { assets: [...new Set(mark.assets)] }
                      : {}),
                  ...(mark.criticality
                      ? { criticality: mark.criticality }
                      : {}),
                  ...(mark.note ? { note: mark.note } : {}),
                  ...(by ? { by: by.slice(0, 200) } : {}),
                  at: new Date(),
              };
        // A note alone says nothing a scan can use.
        if (
            !team.removed &&
            !team.exposure &&
            !team.assets &&
            !team.criticality
        )
            throw new BadRequestException('Choose at least one mark.');
        await this.ensureIndex();
        const marked = await this.entries.countDocuments({
            ...filter,
            team: { $exists: true },
        });
        if (
            !marked &&
            (await this.entries.countDocuments({
                ...this.filter(organizationId, repository),
                team: { $exists: true },
            })) >= MAX_AREAS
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
