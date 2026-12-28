import { load } from 'js-yaml';
import { validSuitePaths } from '@libs/runtime/contracts/suite-ci-events';

/** A workflow is data only. Unsupported filters or a partial diff cannot prove a skip. */
export function workflowPaths(content: string | null, onInvalidYaml?: () => void): string[] | undefined {
    if (!content) return;
    try {
        const workflow = load(content) as { on?: { pull_request?: { paths?: unknown } } };
        const paths = workflow?.on?.pull_request?.paths;
        return validSuitePaths(paths) ? paths : undefined;
    } catch {
        onInvalidYaml?.();
        return undefined;
    }
}

function matches(path: string, pattern: string): boolean {
    if (pattern.endsWith('/**')) return path.startsWith(pattern.slice(0, -2));
    const star = pattern.indexOf('*');
    if (star < 0) return path === pattern;
    const end = pattern.slice(star + 1);
    return path.length >= pattern.length - 1 && path.startsWith(pattern.slice(0, star)) &&
        path.endsWith(end) && !path.slice(star, path.length - end.length).includes('/');
}

export function outsideSuitePaths(paths: string[] | undefined, diff: {
    truncated: boolean;
    files: Array<{ path: string; previousPath?: string }>;
    removedFiles?: string[];
}, total?: number): boolean {
    if (!paths?.length || diff.truncated || !diff.files.length || diff.files.length !== total) return false;
    const changed = [...diff.files.flatMap((file) => [file.path, file.previousPath]), ...(diff.removedFiles ?? [])];
    return !changed.some((path) => path && paths.some((pattern) => matches(path, pattern)));
}
