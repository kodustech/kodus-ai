import { AuthoredFilesSchema } from '@libs/runtime/contracts/authored-files';

import { API_VALIDATION_PIPE_OPTIONS } from '../../../utils/api-validation-pipe';
import { UpdateEnvironmentRecipeDto } from '../runtime.dto';
import { ValidationPipe } from '@nestjs/common';

const pipe = new ValidationPipe(API_VALIDATION_PIPE_OPTIONS);
const parse = (body: unknown) => pipe.transform(body, { type: 'body', metatype: UpdateEnvironmentRecipeDto }) as Promise<UpdateEnvironmentRecipeDto>;

// Dev 2026-12-08: every PUT with build files answered 400 "expected object, received array": the pipe's implicit
// conversion turned each { path, content } into an array before the use case's AuthoredFilesSchema read it.
describe('PUT /runtime/environments/:id/recipe body', () => {
    it('keeps the .kodus/ build files as the objects the use case validates', async () => {
        const files = [{ path: '.kodus/Dockerfile.app', content: 'FROM node:24\n' }, { path: '.kodus/compose.yml', content: 'services: {}\n' }];
        const body = await parse({ content: 'version: 1\n', files });
        expect(body.files).toEqual(files);
        expect(AuthoredFilesSchema.safeParse(body.files).success).toBe(true);
    });
});

it('only accepts an explicit boolean to switch the YAML source', async () => {
    for (const followDefaultBranch of [false, true]) {
        expect((await parse({ content: 'version: 1', followDefaultBranch })).followDefaultBranch).toBe(followDefaultBranch);
    }
    await expect(parse({ content: 'version: 1', followDefaultBranch: 'false' })).rejects.toThrow();
});

it('accepts a Git source without inline YAML and rejects a string preview flag', async () => {
    const gitSource = { repositoryId: 'repo', path: 'configs/dev.yaml', branch: 'release/dev', buildFiles: ['.kodus/Dockerfile'] };
    expect((await parse({ gitSource, validateOnly: true })).gitSource).toEqual(gitSource);
    await expect(parse({ gitSource, validateOnly: 'false' })).rejects.toThrow();
    await expect(parse({})).rejects.toThrow();
});
