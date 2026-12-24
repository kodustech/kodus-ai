import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { scanControllers, TENANT_ID_KEY } from './tenant-id-shapes.shared';

describe('reading the tenant ids a handler declares', () => {
    let dir: string;

    beforeAll(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenant-shapes-'));
        fs.writeFileSync(
            path.join(dir, 'sample.dto.ts'),
            `
            export interface Filters { organizationId?: string; page?: number }
            export class BaseDto { teamId: string }
            export class SampleDto extends BaseDto {
                name: string;
                filters: Filters;
                items: Array<{ teamIds: string[]; label: string }>;
                organizationAndTeamData: { teamId: string };
            }
            export type Loose = Partial<SampleDto> & { extra: Record<string, unknown> };
            `,
        );
        fs.writeFileSync(
            path.join(dir, 'sample.controller.ts'),
            `
            import { SampleDto, Loose } from './sample.dto';
            @UseGuards(FirstGuard)
            @Controller('sample')
            export class SampleController {
                @Post('/typed')
                @UseGuards(SecondGuard)
                typed(@Body() body: SampleDto, @Query('teamIdClone') clone: string) {}

                @Get('/list')
                @Public()
                list(@Body() body: SampleDto[], @Param('id') id: string) {}

                @Put('/loose')
                loose(@Body() body: Loose, @Query() query: any) {}

                notAHandler(@Body() body: SampleDto) {}
            }
            `,
        );
    });

    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('follows a DTO through its parent, its nested types and its lists', () => {
        const [controller] = scanControllers(dir);
        const typed = controller.handlers.find((h) => h.name === 'typed')!;

        expect(controller.classGuards).toEqual(['FirstGuard']);
        expect(typed.guards).toEqual(['SecondGuard']);
        expect(
            typed.inputs.map((i) => `${i.source}.${i.keyPath}`).sort(),
        ).toEqual([
            'body.filters.organizationId',
            'body.items[].teamIds',
            'body.organizationAndTeamData',
            'body.teamId',
            'query.teamIdClone',
        ]);
    });

    it('marks the items of a body that is a list, and a handler that is public', () => {
        const [controller] = scanControllers(dir);
        const list = controller.handlers.find((h) => h.name === 'list')!;

        expect(list.isPublic).toBe(true);
        expect(list.inputs.map((i) => i.keyPath)).toContain('[].teamId');
        expect(list.inputs.map((i) => i.keyPath)).toContain(
            '[].filters.organizationId',
        );
    });

    it('reports a type that lists no keys instead of passing it', () => {
        const [controller] = scanControllers(dir);
        const loose = controller.handlers.find((h) => h.name === 'loose')!;

        expect(loose.inputs.map((i) => i.keyPath)).toContain('teamId');
        expect(loose.unread.map((u) => `${u.source} ${u.type}`).sort()).toEqual(
            ['body extra: Record<string, unknown>', 'query any'],
        );
        expect(controller.handlers.map((h) => h.name)).not.toContain(
            'notAHandler',
        );
    });

    it('takes a key for a tenant id by its name', () => {
        for (const key of [
            'teamId',
            'teamIds',
            'teamIdClone',
            'targetTeamId',
            'team_id',
            'organizationId',
            'organisationId',
            'sourceOrganizationId',
            'orgId',
            'organizationAndTeamData',
        ]) {
            expect(`${key}:${TENANT_ID_KEY.test(key)}`).toBe(`${key}:true`);
        }
        for (const key of ['team', 'organization', 'id', 'name', 'repositoryId']) {
            expect(`${key}:${TENANT_ID_KEY.test(key)}`).toBe(`${key}:false`);
        }
    });
});
