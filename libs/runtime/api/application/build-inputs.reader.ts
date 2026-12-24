import { BUILD_INPUT_MAX_BYTES, BUILD_INPUTS_MAX_FILES, buildInputContentDigest, buildInputPathsOf, buildInputsDigest } from '@libs/runtime/run/build-inputs';
import { parseRecipe } from '@libs/runtime/protocol/recipe';

import type { OrgTeam, RuntimeGitPort } from '../domain/ports';

type Target = OrgTeam & { repositoryId: string; repositoryName: string; sha: string };

const READ_PARALLEL = 6;
const BATCH_SIZE = 50;

/**
 * The digest of what changes the environment's build at a commit (lockfiles, package manifests, Dockerfiles and the compose
 * files the recipe names; libs/runtime/run/build-inputs.ts), for the template's key (docs/runtime/host-providers.md §8.2.2).
 * Undefined, never an error, when it cannot be told: no listing on this platform, a Git failure, a file that cannot be read,
 * more files than the bound, or none. The template then keys on the commit as before, so a wrong answer here can only cost a
 * rebuild, never serve a template that skipped a dependency change.
 */
export async function readBuildInputsDigest(
    git: Pick<RuntimeGitPort, 'readFileAtCommit' | 'readFilesAtCommit' | 'listFilesAtCommit' | 'listFileSizesAtCommit' | 'readSubmoduleAtCommit'>,
    target: Target,
    recipeContent: string | null,
): Promise<string | undefined> {
    try {
        const sized = git.readFilesAtCommit && git.listFileSizesAtCommit ? await git.listFileSizesAtCommit(target) : undefined;
        if (sized === 'unsupported_platform') return undefined;
        const listing = sized ? sized.map((f) => f.path) : await git.listFilesAtCommit?.(target);
        if (!listing || listing === 'unsupported_platform') return undefined;
        const parsed = recipeContent ? parseRecipe(recipeContent) : undefined;
        const paths = buildInputPathsOf(listing, parsed?.ok ? parsed.recipe.composeFiles : []);
        if (paths.length === 0 || paths.length > BUILD_INPUTS_MAX_FILES) return undefined;
        const entries: Array<{ path: string; digest: string }> = [];
        // A submodule's files are not in the listing (a gitlink is no blob): its pinned commit stands for them, so a change
        // of pin alone is a new key. Unreadable: no digest, the template keys on the commit.
        for (const path of parsed?.ok ? (parsed.recipe.submodules ?? []) : []) {
            const pin = git.readSubmoduleAtCommit ? await git.readSubmoduleAtCommit({ ...target, path }) : 'unsupported_platform';
            if (!pin || pin === 'unsupported_platform') return undefined;
            entries.push({ path: `submodule:${path}`, digest: `gitlink:${pin.sha}` });
        }
        // Keep the original six-file memory ceiling even for a tree full of large lockfiles.
        // Unknown sizes reserve a full slot. Batch small manifests into a single provider query.
        const sizes = new Map(sized?.map(({ path, size }) => [path, size]));
        const limit = git.readFilesAtCommit ? BATCH_SIZE : READ_PARALLEL;
        for (let i = 0; i < paths.length;) {
            const batch: string[] = [];
            let remaining = READ_PARALLEL * BUILD_INPUT_MAX_BYTES;
            while (i < paths.length && batch.length < limit) {
                const size = sizes.get(paths[i]) ?? -1;
                if (size > BUILD_INPUT_MAX_BYTES) return undefined;
                const bytes = size >= 0 ? size : BUILD_INPUT_MAX_BYTES;
                if (bytes > remaining) break;
                remaining -= bytes;
                batch.push(paths[i++]);
            }
            const input = { ...target, maxBytes: BUILD_INPUT_MAX_BYTES };
            const files = git.readFilesAtCommit
                ? await git.readFilesAtCommit({ ...input, paths: batch })
                : new Map(await Promise.all(batch.map(async (path) => [path, await git.readFileAtCommit({ ...input, path })] as const)));
            if (files === 'unsupported_platform') return undefined;
            for (const path of batch) {
                const text = files.get(path);
                // A file listed and not readable is not "unchanged": no digest.
                if (typeof text !== 'string' || text === 'unsupported_platform') return undefined;
                entries.push({ path, digest: buildInputContentDigest(path, text) });
            }
        }
        return buildInputsDigest(entries);
    } catch {
        return undefined;
    }
}
