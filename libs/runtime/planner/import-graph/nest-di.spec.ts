import { nestDiOf } from './nest-di';

const resolve = (spec: string) => (spec.startsWith('.') ? `src/${spec.replace(/^\.\//, '')}.ts` : undefined);

describe('nestDiOf', () => {
    it('reads the bindings of a module, through named and namespace imports and useExisting', () => {
        const text = [
            "import { Module } from '@nestjs/common';",
            "import * as ports from './ports';",
            "import { Impl } from './impl';",
            "import { Alias } from './alias';",
            '@Module({ providers: [Impl, { provide: ports.REPO, useClass: Impl }, { provide: Alias, useExisting: Impl }, { provide: LOCAL, useValue: 1 }] })',
            'export class M {}',
        ].join('\n');
        expect(nestDiOf('src/m.module.ts', text, resolve)).toEqual({
            binds: [
                { token: 'src/ports.ts#REPO', impl: 'src/impl.ts#Impl' },
                { token: 'src/alias.ts#Alias', impl: 'src/impl.ts#Impl' },
            ],
        });
    });

    it('reads the tokens a class is given: @Inject, forwardRef and constructor parameter types', () => {
        const text = [
            "import { Inject, Injectable, forwardRef } from '@nestjs/common';",
            "import { REPO, IRepo } from './ports';",
            "import { Other } from './other';",
            "import { Clock } from './clock';",
            '@Injectable()',
            'export class S {',
            '    constructor(@Inject(REPO) private readonly repo: IRepo, @Inject(forwardRef(() => Other)) private readonly other: Other, private readonly clock: Clock, private readonly n: number) {}',
            '}',
        ].join('\n');
        expect(new Set(nestDiOf('src/s.ts', text, resolve).injects)).toEqual(new Set(['src/ports.ts#REPO', 'src/ports.ts#IRepo', 'src/other.ts#Other', 'src/clock.ts#Clock']));
    });

    it('answers nothing for a file that neither binds nor injects, and for a name it cannot place', () => {
        expect(nestDiOf('src/a.ts', 'export const a = 1;', resolve)).toEqual({});
        expect(nestDiOf('src/b.ts', "import { X } from 'pkg';\n@Injectable()\nexport class B { constructor(@Inject(X) x) {} }", resolve)).toEqual({});
    });
});
