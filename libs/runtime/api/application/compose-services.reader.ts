import { parseRecipe } from '@libs/runtime/protocol/recipe';
import { composeServiceRoots } from '@libs/runtime/run/recipe-inference';
import type { SetupService } from '@libs/runtime/run/service-attribution';

import type { OrgTeam, RuntimeGitPort } from '../domain/ports';

type Target = OrgTeam & { repositoryId: string; repositoryName: string; sha: string };

/** What the cell boots when the recipe names no compose file (Compose's own default names, in its order). */
const DEFAULT_COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];
const COMPOSE_MAX_BYTES = 262_144;

/**
 * Every compose service of the recipe's compose files at a commit, with the repository directories its code lives in,
 * for the setup record (service-attribution.ts): which service a changed file belongs to when that service is not booted.
 * Undefined, never an error, when it cannot be told: no recipe, a Git failure, a file that cannot be read or parsed. The
 * Run then makes no such claim. Only paths and names are kept, never file content.
 */
export async function readComposeServices(
    git: Pick<RuntimeGitPort, 'readFileAtCommit'>,
    target: Target,
    recipeContent: string | null,
    onError: (error: unknown) => void,
): Promise<SetupService[] | undefined> {
    try {
        const parsed = recipeContent ? parseRecipe(recipeContent) : undefined;
        if (!parsed?.ok) return undefined;
        const named = parsed.recipe.composeFiles.map((f) => f.replace(/^\.\//, ''));
        const read = async (path: string) => {
            const text = await git.readFileAtCommit({ ...target, path, maxBytes: COMPOSE_MAX_BYTES });
            return text === null || text === 'unsupported_platform' ? undefined : { path, text };
        };
        const files: Array<{ path: string; text: string }> = [];
        if (named.length) {
            for (const path of named) {
                const file = await read(path);
                // A named file the commit lacks or the API cannot give: the picture would be partial.
                if (!file) return undefined;
                files.push(file);
            }
        } else {
            for (const path of DEFAULT_COMPOSE_FILES) {
                const file = await read(path);
                if (file) {
                    files.push(file);
                    break;
                }
            }
        }
        if (!files.length) return undefined;
        const services = composeServiceRoots(files);
        return services?.length ? services : undefined;
    } catch (error) {
        onError(error);
        return undefined;
    }
}
