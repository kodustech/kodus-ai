import { BadRequestException } from '@nestjs/common';

import { ParametersKey } from '@libs/core/domain/enums/parameters-key.enum';
import { ENTITIES } from '@libs/core/infrastructure/database/typeorm/entities';
import { KodusDataSource } from '@libs/core/infrastructure/database/typeorm/kodus-data-source';
import { ParametersService } from '@libs/organization/infrastructure/adapters/services/parameters.service';

import { ParametersRepository } from './parameters.repository';
import { ParametersModel } from './schemas/parameters.model';

/**
 * The real repository and service over the product's entities, with the
 * Postgres query runner replaced by a recorder: the statements are the ones
 * TypeORM builds, read where they would be sent. No connection is opened.
 */
describe('Team parameters are read and written for a named team', () => {
    const TEAM = '11111111-1111-1111-1111-111111111111';
    const sent: Array<{ sql: string; params: unknown[] }> = [];
    let repository: ParametersRepository;
    let service: ParametersService;

    beforeAll(async () => {
        const dataSource = new KodusDataSource({
            type: 'postgres',
            entities: ENTITIES,
        } as any);
        await (dataSource as any).buildMetadatas();

        const runner = dataSource.driver.createQueryRunner('master') as any;
        const proto = Object.getPrototypeOf(runner);
        proto.connect = async () => ({});
        proto.release = async () => undefined;
        proto.query = async (
            sql: string,
            params: unknown[],
            structured?: boolean,
        ) => {
            sent.push({ sql: sql.replace(/\s+/g, ' '), params });
            return structured ? { records: [], raw: [], affected: 0 } : [];
        };

        repository = new ParametersRepository(
            dataSource.getRepository(ParametersModel),
        );
        service = new ParametersService(repository as any);
    });

    beforeEach(() => {
        sent.length = 0;
    });

    const NO_TEAM: Array<[string, unknown]> = [
        ['an undefined id', { uuid: undefined }],
        ['a null id', { uuid: null }],
        ['an empty id', { uuid: '' }],
        ['no id at all', {}],
        ['an undefined team', undefined],
        ['a null team', null],
    ];

    describe.each(NO_TEAM)(
        'a filter that names the team with %s',
        (_l, team) => {
            const filter = {
                team,
                configKey: ParametersKey.CENTRALIZED_CONFIG,
                active: true,
            } as any;

            it('reads no row with findOne', async () => {
                await expect(
                    repository.findOne(filter),
                ).resolves.toBeUndefined();
                expect(sent).toEqual([]);
            });

            it('reads no row with find', async () => {
                await expect(repository.find(filter)).resolves.toEqual([]);
                expect(sent).toEqual([]);
            });

            it('writes no row with update', async () => {
                await expect(
                    repository.update(filter, { active: false } as any),
                ).resolves.toBeUndefined();
                expect(sent).toEqual([]);
            });
        },
    );

    it('reads the rows of the team it is given', async () => {
        await repository.findOne({
            team: { uuid: TEAM },
            configKey: ParametersKey.CENTRALIZED_CONFIG,
            active: true,
        } as any);

        expect(sent).toHaveLength(1);
        expect(sent[0].sql).toMatch(/"team_id" = \$\d+/);
        expect(sent[0].params).toContain(TEAM);
    });

    it('still searches every team when the filter names none', async () => {
        await repository.find({
            configKey: ParametersKey.CODE_REVIEW_CONFIG,
            active: true,
        } as any);

        expect(sent).toHaveLength(1);
        expect(sent[0].sql).not.toMatch(/"team_id" = \$\d+/);
    });

    describe('saving a parameter', () => {
        it.each([
            ['undefined', undefined],
            ['null', null],
            ['empty', ''],
            ['not a string', { $ne: null }],
        ])(
            'is refused before any statement when the team is %s',
            async (_label, teamId) => {
                for (const key of [
                    ParametersKey.CENTRALIZED_CONFIG,
                    ParametersKey.LANGUAGE_CONFIG,
                    ParametersKey.CODE_REVIEW_CONFIG,
                ]) {
                    await expect(
                        service.createOrUpdateConfig(
                            key,
                            { enabled: false } as any,
                            {
                                organizationId: 'org-1',
                                teamId: teamId as any,
                            },
                        ),
                    ).rejects.toBeInstanceOf(BadRequestException);
                }

                expect(sent).toEqual([]);
            },
        );

        it("looks the stored value up in the caller's team", async () => {
            await service
                .createOrUpdateConfig(
                    ParametersKey.CENTRALIZED_CONFIG,
                    { enabled: false } as any,
                    { organizationId: 'org-1', teamId: TEAM },
                )
                .catch(() => undefined);

            expect(sent[0].sql).toMatch(/^SELECT /);
            expect(sent[0].sql).toMatch(/"team_id" = \$\d+/);
            expect(sent[0].params).toContain(TEAM);
        });
    });
});
