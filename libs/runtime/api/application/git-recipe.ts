import { z } from 'zod';
import { AUTHORED_FILES_LIMITS, AuthoredFilesSchema } from '@libs/runtime/contracts/authored-files';
import { RUNTIME_RECIPE_MAX_BYTES } from '@libs/runtime/contracts/runtime-commands';
import { RepositoryFullNameSchema } from '@libs/runtime/contracts/workspace';
import type { GitRecipeSource, ProductEnvironment, RuntimeGitPort, RuntimeOrgRepositories } from '../domain/ports';

const sourceSchema = z.strictObject({
    repositoryId: z.string().min(1).max(256),
    path: z.string().max(256).regex(/^(?:[\w.-]+\/)*[\w.-]+\.ya?ml$/).refine(path =>
        path.split('/').every(part => part !== '.' && part !== '..' && part.toLowerCase() !== '.git')),
    branch: z.string().max(255).regex(/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/).refine(branch =>
        !branch.includes('..') && branch !== 'HEAD' && !branch.startsWith('refs/') &&
        branch.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock'))),
    buildFiles: z.array(z.string()).min(1).max(AUTHORED_FILES_LIMITS.files).optional(),
}).partial({ branch: true });

export type GitSourceInput = z.infer<typeof sourceSchema>;
export class RecipeSourceError extends Error {}

export function parseGitSource(input: unknown): GitSourceInput {
    const result = sourceSchema.safeParse(input);
    if (!result.success) throw new RecipeSourceError('Select a repository, a valid branch and a relative YAML path.');
    const { buildFiles, path } = result.data;
    if (buildFiles && (buildFiles.includes(path) || !AuthoredFilesSchema.safeParse(buildFiles.map(path => ({ path, content: '' }))).success)) {
        throw new RecipeSourceError('Use up to four distinct build files directly under .kodus/, excluding recipe files.');
    }
    return result.data;
}

/** Only a connected repository in the environment's team may supply executable configuration.
 * It is not a workspace member and never receives a checkout token. */
export async function resolveGitSource(env: ProductEnvironment, input: GitSourceInput, repositories: RuntimeOrgRepositories): Promise<GitRecipeSource & { integrationId: string }> {
    const { repositories: connected, teamId } = await repositories.list(env.organizationId);
    const matches = connected.filter(r => r.repositoryId === input.repositoryId);
    if (teamId !== env.teamId || matches.length !== 1 || !matches[0].integrationId || !RepositoryFullNameSchema.safeParse(matches[0].repositoryName).success) {
        throw new RecipeSourceError('Select a connected repository with a unique owner and name in this team.');
    }
    return { ...input, integrationId: matches[0].integrationId, repositoryName: matches[0].repositoryName };
}

/** The recipe and every explicitly tracked build file are one snapshot, even if the branch moves mid-read. */
export async function readGitRecipe(
    git: Pick<RuntimeGitPort, 'getDefaultBranchHead' | 'readFileAtCommit'>,
    env: ProductEnvironment,
    source: GitRecipeSource,
    primary?: { sha: string; branch: string },
) {
    const { repositoryId, repositoryName, branch, path, buildFiles } = source;
    const repo = { organizationId: env.organizationId, teamId: env.teamId, integrationId: source.integrationId, repositoryId, repositoryName };
    const samePrimary = primary && repositoryId === env.repositoryId && (!branch || branch === primary.branch);
    const head = samePrimary ? { ...primary, status: 'ok' as const } : await git.getDefaultBranchHead({ ...repo, ...(branch ? { branch } : {}) });
    if (head.status !== 'ok' || (branch && head.branch !== branch)) {
        throw new RecipeSourceError('Cannot resolve the configuration branch. Check its name and Git provider support.');
    }
    const read = async (file: string, maxBytes: number) => {
        const text = await git.readFileAtCommit({ ...repo, sha: head.sha, path: file, maxBytes });
        if (typeof text !== 'string' || text === 'unsupported_platform' || !text.trim() || Buffer.byteLength(text) > maxBytes) {
            throw new RecipeSourceError(`Cannot read ${file}. Check access, file size and contents.`);
        }
        return text;
    };
    const content = await read(path, RUNTIME_RECIPE_MAX_BYTES);
    const files = buildFiles && await Promise.all(buildFiles.map(async path => ({ path, content: await read(path, AUTHORED_FILES_LIMITS.fileBytes) })));
    if (files && !AuthoredFilesSchema.safeParse(files).success) throw new RecipeSourceError('Git build files exceed the environment limits.');
    return { content, files, sha: head.sha, branch: head.branch };
}
