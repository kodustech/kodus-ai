import { CheckImplementationJobPayload } from '../domain/interfaces/check-implementation-job.interface';
import { suggestionLocations } from '@libs/code-review/infrastructure/agents/engine/suggestion-locations';
import { FileChange } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import type {
    ChangedFilesSource,
    IPullRequestManagerService,
} from '../domain/contracts/PullRequestManagerService.contract';

export async function implementationFiles({
    manager,
    payload,
    fromSha,
    toSha,
    suggestionsToCheck,
    changedFiles,
    diffSource,
    removedFiles,
}: {
    manager: Pick<IPullRequestManagerService, 'getFilePatchesBetweenCommits'>;
    payload: Pick<
        CheckImplementationJobPayload,
        'organizationAndTeamData' | 'repository'
    >;
    fromSha?: string;
    toSha?: string;
    suggestionsToCheck: Parameters<typeof suggestionLocations>[0][];
    changedFiles: Pick<FileChange, 'filename' | 'patch'>[];
    diffSource?: ChangedFilesSource;
    removedFiles: string[];
}) {
    // 3b. A diff that cannot say what changed in a suggestion's file
    // (the whole PR after a base-branch merge past the provider's
    // compare cap, a file the provider sent without its patch): read
    // that file at the reviewed commit and at the head instead.
    let filesToCheck: Pick<FileChange, 'filename' | 'patch'>[] = changedFiles;
    const anchorFiles = [
        ...new Set(
            suggestionsToCheck.flatMap((s) =>
                s.relevantFile ? suggestionLocations(s).map((l) => l.file) : [],
            ),
        ),
    ];
    const withoutPatch = new Set(
        changedFiles.filter((f) => !f.patch).map((f) => f.filename),
    );
    const unreadable =
        diffSource === 'full'
            ? anchorFiles
            : anchorFiles.filter((f) => withoutPatch.has(f));
    let readAtCommits = 0;
    if (fromSha && toSha && fromSha !== toSha && unreadable.length) {
        const read = await manager.getFilePatchesBetweenCommits({
            organizationAndTeamData: payload.organizationAndTeamData,
            repository: {
                id: payload.repository.id,
                name: payload.repository.name,
                fullName: payload.repository.fullName,
            },
            filenames: unreadable,
            fromSha,
            toSha,
        });
        if (read) {
            readAtCommits = unreadable.length;
            removedFiles = [...new Set([...removedFiles, ...read.removed])];
            if (diffSource === 'full') {
                // A file that could not be read stays without a
                // patch, so its suggestions are recorded as not
                // measured instead of left unchecked.
                filesToCheck = [
                    ...read.files,
                    ...read.unreadable.map((filename) => ({
                        filename,
                        patch: undefined,
                    })),
                ];
                diffSource = 'contents';
            } else {
                const patched = new Map(
                    read.files.map((f) => [f.filename, f.patch]),
                );
                filesToCheck = changedFiles.map((f) =>
                    patched.has(f.filename)
                        ? {
                              ...f,
                              patch: patched.get(f.filename),
                          }
                        : f,
                );
            }
        }
    }

    return { filesToCheck, diffSource, removedFiles, readAtCommits };
}
