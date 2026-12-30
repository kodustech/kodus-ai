import { TerraformCode } from './terraform-code';

const team = { organizationId: 'org-1', teamId: 'team-1' };
const bucket = (name: string) =>
    'resource "aws_s3_bucket" "b" {\n  bucket = "' + name + '"\n}\n';

function setup(
    files: Record<string, string>,
    repos = [{ id: '7', name: 'infra' }],
) {
    const integrationConfig = {
        findIntegrationConfigFormatted: jest.fn().mockResolvedValue(repos),
    };
    const git = {
        getDefaultBranch: jest.fn().mockResolvedValue('main'),
        getRepositoryAllFiles: jest.fn().mockResolvedValue(
            Object.entries(files).map(([path, body]) => ({
                path,
                filename: path.split('/').pop(),
                type: 'file',
                sha: 'x',
                size: body.length,
            })),
        ),
        getRepositoryContentFile: jest.fn(
            async ({ file }: { file: { filename: string } }) => {
                const body = files[file.filename];
                if (body === 'FAIL') throw Error('boom');
                return {
                    data: {
                        content: Buffer.from(body).toString('base64'),
                        encoding: 'base64',
                    },
                };
            },
        ),
    };
    return {
        code: new TerraformCode(integrationConfig as any, git as any),
        git,
        integrationConfig,
    };
}

describe('TerraformCode', () => {
    it('reads nothing without a Terraform source', async () => {
        const { code, git } = setup({});
        await expect(
            code.read(team, { kind: 'none' }),
        ).resolves.toBeUndefined();
        expect(git.getRepositoryAllFiles).not.toHaveBeenCalled();
    });

    it('reads only .tf files under the folder, from the default branch', async () => {
        const { code, git } = setup({
            'infra/aws/s3.tf': bucket('acme-assets'),
            'infra/aws/prod.tfvars': bucket('secret-like'),
            'infra/aws/terraform.tfstate': bucket('state'),
            'other/s3.tf': bucket('outside'),
        });
        const read = await code.read(team, {
            kind: 'terraform',
            repositories: [{ id: '7', path: 'infra/aws/' }],
        });
        expect(git.getRepositoryAllFiles).toHaveBeenCalledWith(
            expect.objectContaining({
                repository: { id: '7', name: 'infra' },
                filters: expect.objectContaining({
                    branch: 'main',
                    filePatterns: ['infra/aws/**/*.tf'],
                }),
                throwOnError: true,
            }),
        );
        expect(
            git.getRepositoryContentFile.mock.calls.map(
                ([p]) => p.file.filename,
            ),
        ).toEqual(['infra/aws/s3.tf']);
        expect(read).toEqual({
            declarations: [
                expect.objectContaining({
                    repository: 'infra',
                    file: 'infra/aws/s3.tf',
                    line: 2,
                    name: 'acme-assets',
                }),
            ],
            files: 1,
            partial: false,
        });
    });

    it('skips a repository the team no longer has and marks unreadable files', async () => {
        const { code, git } = setup({ 'a.tf': bucket('one'), 'b.tf': 'FAIL' }, [
            { id: '7', name: 'infra' },
        ]);
        const read = await code.read(team, {
            kind: 'terraform',
            repositories: [{ id: '7' }, { id: '99' }],
        });
        expect(git.getDefaultBranch).toHaveBeenCalledTimes(1);
        expect(read).toMatchObject({ files: 1, partial: true });
        expect(read?.declarations.map((d) => d.name)).toEqual(['one']);
    });

    it('answers partial, not a failure, when the repository cannot be listed', async () => {
        const { code, git } = setup({});
        git.getRepositoryAllFiles.mockRejectedValue(Error('listing failed'));
        await expect(
            code.read(team, { kind: 'terraform', repositories: [{ id: '7' }] }),
        ).resolves.toEqual({ declarations: [], files: 0, partial: true });
    });
});

it.each(['./infra', 'infra//', './infra/.'])(
    'reads the folder written as %s',
    async (path) => {
        const { code, git } = setup({ 'infra/s3.tf': bucket('acme-assets') });
        const read = await code.read(team, {
            kind: 'terraform',
            repositories: [{ id: '7', path }],
        });
        expect(
            git.getRepositoryAllFiles.mock.calls[0][0].filters.filePatterns,
        ).toEqual(['infra/**/*.tf']);
        expect(read).toMatchObject({ files: 1, partial: false });
    },
);

it('answers partial at the deadline when a Git call never ends', async () => {
    jest.useFakeTimers();
    try {
        const { code, git } = setup({ 'a.tf': bucket('one') });
        git.getRepositoryContentFile.mockReturnValue(
            new Promise(() => undefined) as never,
        );
        const read = code.read(team, {
            kind: 'terraform',
            repositories: [{ id: '7' }],
        });
        await jest.advanceTimersByTimeAsync(60_001);
        await expect(read).resolves.toMatchObject({ files: 0, partial: true });
    } finally {
        jest.useRealTimers();
    }
});
