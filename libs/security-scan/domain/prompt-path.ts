/**
 * A path as a prompt may carry it: a name is the repository's text, so one
 * that could hold a sentence or markup is replaced by `instead`.
 */
export const promptPath = (path: string, instead: string) =>
    /^[\w@+()[\].~/-]+$/.test(path) ? path : instead;
