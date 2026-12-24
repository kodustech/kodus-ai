/**
 * Whether a Git read failed because the file is over the limit asked for: that file cannot be read, the platform is fine.
 * The platforms word it as "<path> is N bytes, more than M" or "<path> is larger than M bytes".
 */
export const isFileTooLarge = (error: unknown): boolean =>
    error instanceof Error && / is (?:\d+ bytes, more than \d+|larger than \d+ bytes)$/.test(error.message);
