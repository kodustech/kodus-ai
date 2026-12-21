import { GraphContextService } from './graph-context.service';
import { zeroContextPatch } from './zero-context-patch';

/** The `+start,count` spans kodus-graph reads (count 0 is skipped there). */
function newSpans(patch: string): Array<[number, number]> {
    return [...patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)].map(
        (m) => {
            const start = Number(m[1]);
            const count = m[2] === undefined ? 1 : Number(m[2]);
            return [start, start + count - 1];
        },
    );
}

describe('zeroContextPatch', () => {
    // handle: lines 1-5, bulk: lines 7-9. Only the last line of handle changes.
    const editLastLineOfHandle = [
        '@@ -2,7 +2,7 @@ function handle() {',
        '   const a = 1;',
        '   const b = 2;',
        '-  return a;',
        '+  return a + b;',
        ' }',
        ' ',
        ' function bulk() {',
    ].join('\n');

    it('keeps only the changed lines, so a neighbour function is not in the span', () => {
        const patch = zeroContextPatch(editLastLineOfHandle);

        expect(newSpans(patch)).toEqual([[4, 4]]);
        expect(patch).toContain('+  return a + b;');
        expect(patch).not.toContain('function bulk');
    });

    it('splits a hunk into one span per run of changes', () => {
        const patch = zeroContextPatch(
            [
                '@@ -10,7 +10,8 @@',
                ' a',
                '+b',
                ' c',
                ' d',
                '-e',
                '+f',
                '+g',
            ].join('\n'),
        );

        expect(newSpans(patch)).toEqual([
            [11, 11],
            [14, 15],
        ]);
    });

    it('anchors a pure deletion on the line before it', () => {
        const patch = zeroContextPatch(
            ['@@ -20,5 +20,3 @@', ' x', ' y', '-gone1', '-gone2', ' z'].join(
                '\n',
            ),
        );

        expect(newSpans(patch)).toEqual([[21, 21]]);
        expect(patch).toContain(' y\n-gone1\n-gone2');
    });

    it('anchors a deletion at the top of the file on the line after it', () => {
        const patch = zeroContextPatch(
            ['@@ -1,3 +1,2 @@', '-gone', ' kept', ' more'].join('\n'),
        );

        expect(newSpans(patch)).toEqual([[1, 1]]);
    });

    // Each patch is the provider's (3 context lines) for a decorator-only
    // change, and each range is the decorated function's `line_start`/
    // `line_end` (0-based) that kodus-graph 0.3.3 parsed from the head. In TS
    // and Python the range starts at the signature, below the decorators.
    // kodus-graph marks a function changed when `line_start + 1`..`line_end
    // + 1` overlaps a hunk's new span.
    it.each([
        [
            'removing a NestJS decorator',
            [
                '@@ -7,7 +7,6 @@ export class UsersController {',
                '     constructor(private readonly service: UsersService) {}',
                ' ',
                '     @Get()',
                '-    @UseGuards(AuthGuard)',
                '     list() {',
                '         return this.service.findAll();',
                '     }',
            ],
            [9, 11],
        ],
        [
            'removing the upper of two stacked NestJS decorators',
            [
                '@@ -6,7 +6,6 @@ export class UsersController {',
                ' ',
                '     constructor(private readonly service: UsersService) {}',
                ' ',
                '-    @Get()',
                '     @UseGuards(AuthGuard)',
                '     list() {',
                '         return this.service.findAll();',
            ],
            [9, 11],
        ],
        [
            'adding a NestJS decorator',
            [
                '@@ -13,6 +13,7 @@ export class UsersController {',
                '     }',
                ' ',
                "     @Get(':id')",
                '+    @UseGuards(AuthGuard)',
                '     show(id: string) {',
                '         return this.service.findOne(id);',
                '     }',
            ],
            [16, 18],
        ],
        [
            'editing a NestJS decorator',
            [
                '@@ -7,7 +7,7 @@ export class UsersController {',
                '     constructor(private readonly service: UsersService) {}',
                ' ',
                '     @Get()',
                '-    @UseGuards(AuthGuard)',
                '+    @UseGuards(AdminGuard)',
                '     list() {',
                '         return this.service.findAll();',
                '     }',
            ],
            [10, 12],
        ],
        [
            'removing a Django decorator',
            [
                '@@ -1,7 +1,6 @@',
                ' from django.contrib.auth.decorators import login_required',
                ' ',
                ' ',
                '-@login_required',
                ' def profile(request):',
                '     return render_profile(request)',
                ' ',
            ],
            [3, 4],
        ],
        [
            'adding a Django decorator',
            [
                '@@ -10,5 +10,6 @@ def render_profile(request):',
                '     return request.user',
                ' ',
                ' ',
                '+@login_required',
                ' def other(request):',
                '     return profile(request)',
            ],
            [13, 14],
        ],
        [
            'editing a Django decorator',
            [
                '@@ -1,7 +1,7 @@',
                ' from django.contrib.auth.decorators import login_required',
                ' ',
                ' ',
                '-@login_required',
                '+@login_required(login_url="/x")',
                ' def profile(request):',
                '     return render_profile(request)',
                ' ',
            ],
            [4, 5],
        ],
        [
            'removing a Java annotation',
            [
                '@@ -2,7 +2,6 @@ package app;',
                ' ',
                ' public class UserService {',
                ' ',
                '-    @Transactional',
                '     public void save(User user) {',
                '         repo.persist(user);',
                '     }',
            ],
            [4, 6],
        ],
    ])(
        'keeps %s on the function it decorates',
        (_case, lines, [lineStart, lineEnd]) => {
            const spans = newSpans(zeroContextPatch(lines.join('\n')));

            expect(
                spans.some(
                    ([start, end]) =>
                        lineStart + 1 <= end && lineEnd + 1 >= start,
                ),
            ).toBe(true);
        },
    );

    /** kodus-graph's overlap test, on a 0-based `[line_start, line_end]`. */
    const overlaps = (patch: string, [lineStart, lineEnd]: number[]) =>
        newSpans(patch).some(
            ([start, end]) => lineStart + 1 <= end && lineEnd + 1 >= start,
        );

    // Same as above: provider patches, and the head ranges kodus-graph
    // 0.3.3 parsed (Rust ranges start at `pub fn`, below the attributes).
    it.each([
        [
            'an edit inside a multi-line decorator',
            [
                '@@ -19,6 +19,7 @@ export class TeamsController {',
                '     @ApiResponse({',
                '         status: 200,',
                "         description: 'The teams',",
                '+        type: TeamDto,',
                '     })',
                '     list() {',
                '         return this.service.findAll();',
            ],
            [23, 25],
        ],
        [
            'a guard added to a multi-line decorator',
            [
                '@@ -27,6 +27,7 @@ export class TeamsController {',
                "     @Delete(':id')",
                '     @UseGuards(',
                '         AuthGuard,',
                '+        AdminGuard,',
                '     )',
                '     remove(id: string) {',
                '         return this.service.remove(id);',
            ],
            [31, 33],
        ],
        [
            'a guard removed from a multi-line decorator',
            [
                '@@ -28,7 +28,6 @@ export class TeamsController {',
                ' ',
                "     @Delete(':id')",
                '     @UseGuards(',
                '-        AuthGuard,',
                '         AdminGuard,',
                '     )',
                '     remove(id: string) {',
            ],
            [32, 34],
        ],
        [
            'adding a Rust attribute',
            [
                '@@ -7,6 +7,7 @@ impl A {',
                '         A { v: 0 }',
                '     }',
                ' ',
                '+    #[must_use]',
                '     pub fn get(&self) -> u32 {',
                '         self.v',
                '     }',
            ],
            [10, 12],
        ],
        [
            'removing a Rust attribute',
            [
                '@@ -11,7 +11,6 @@ impl A {',
                '         self.v',
                '     }',
                ' ',
                '-    #[inline]',
                '     pub fn set(&mut self, v: u32) {',
                '         self.v = v;',
                '     }',
            ],
            [13, 15],
        ],
        [
            'editing a Rust attribute',
            [
                '@@ -11,7 +11,7 @@ impl A {',
                '         self.v',
                '     }',
                ' ',
                '-    #[inline]',
                '+    #[inline(always)]',
                '     pub fn set(&mut self, v: u32) {',
                '         self.v = v;',
                '     }',
            ],
            [14, 16],
        ],
    ])('keeps %s on the function it decorates', (_case, lines, range) => {
        expect(overlaps(zeroContextPatch(lines.join('\n')), range)).toBe(true);
    });

    it.each([
        [
            'adding',
            [
                '@@ -10,6 +10,11 @@ export class TeamsController {',
                '         return this.service.findOne(id);',
                '     }',
                ' ',
                "+    @Get('by-name/:name')",
                '+    findByName(name: string) {',
                '+        return this.service.findByName(name);',
                '+    }',
                '+',
                '     @Post()',
                '     create(@Body() dto: CreateTeamDto) {',
                '         return this.service.create(dto);',
            ],
            [18, 20],
        ],
        [
            'removing',
            [
                "@@ -5,11 +5,6 @@ import { ApiResponse } from '@nestjs/swagger';",
                ' export class TeamsController {',
                '     constructor(private readonly service: TeamsService) {}',
                ' ',
                "-    @Get(':id')",
                '-    findOne(id: string) {',
                '-        return this.service.findOne(id);',
                '-    }',
                '-',
                '     @Post()',
                '     create(@Body() dto: CreateTeamDto) {',
                '         return this.service.create(dto);',
            ],
            [8, 10],
        ],
    ])(
        'leaves the decorated method below alone when %s a decorated method above it',
        (_case, lines, create) => {
            const patch = zeroContextPatch(lines.join('\n'));

            expect(overlaps(patch, create)).toBe(false);
            expect(patch).not.toContain('@Post()');
        },
    );

    it('stops a decorator run at the declaration, not the function after it', () => {
        const patch = zeroContextPatch(
            [
                '@@ -13,6 +13,7 @@ export class UsersController {',
                '     }',
                ' ',
                "     @Get(':id')",
                '+    @UseGuards(AuthGuard)',
                '     show(id: string) {',
                '         return this.service.findOne(id);',
                '     }',
            ].join('\n'),
        );

        // `list` (11-13 in the head) is above; only show's signature joins.
        expect(newSpans(patch)).toEqual([[16, 17]]);
        expect(patch).toContain(
            '+    @UseGuards(AuthGuard)\n     show(id: string) {\n',
        );
        expect(patch).not.toContain('findOne');
    });

    it('skips the lines of a multi-line decorator to reach the class', () => {
        const patch = zeroContextPatch(
            [
                '@@ -1,4 +1,5 @@',
                "-@Component({ selector: 'a' })",
                '+@Component({',
                "+    selector: 'b',",
                ' })',
                ' export class Foo {',
                '     run() {}',
            ].join('\n'),
        );

        expect(newSpans(patch)).toEqual([[1, 4]]);
        expect(patch).toContain(' export class Foo {');
        expect(patch).not.toContain('run()');
    });

    it('returns a patch with no hunk header unchanged', () => {
        expect(zeroContextPatch('Binary files differ')).toBe(
            'Binary files differ',
        );
    });

    it('is what the review writes to the sandbox for kodus-graph', async () => {
        const writeFile = jest.fn().mockResolvedValue(undefined);
        const sandbox = {
            repoDir: '/repo',
            run: jest.fn().mockResolvedValue({ exitCode: 0, stdout: '' }),
            writeFile,
        };
        const service = new GraphContextService(
            undefined as any,
            undefined as any,
            {} as any,
        );

        await (service as any).writeDiffToSandbox(sandbox, [
            { filename: 'src/handler.ts', patch: editLastLineOfHandle },
        ]);

        const written = writeFile.mock.calls[0][1] as string;
        expect(newSpans(written)).toEqual([[4, 4]]);
    });
});
