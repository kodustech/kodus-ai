type DirtyFieldTree = Record<string, unknown>;

/**
 * react-hook-form's dirtyFields mirrors the form values: `true` on a dirty
 * leaf, nested objects, and arrays for list fields (with `undefined` holes
 * for untouched items), e.g. `{ customAgents: { value: [{ name: true }] } }`.
 * Returns the path of the first dirty leaf, skipping `excludeKeys` at any
 * depth.
 */
function firstDirtyPath(
    value: unknown,
    path: string,
    excludeKeys?: string[],
): string | null {
    if (value === true) {
        return path;
    }
    if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index++) {
            const found = firstDirtyPath(
                value[index],
                path ? `${path}.${index}` : String(index),
                excludeKeys,
            );
            if (found) {
                return found;
            }
        }
        return null;
    }
    if (typeof value === "object" && value !== null) {
        for (const key of Object.keys(value)) {
            if (excludeKeys?.includes(key)) {
                continue;
            }
            const found = firstDirtyPath(
                (value as DirtyFieldTree)[key],
                path ? `${path}.${key}` : key,
                excludeKeys,
            );
            if (found) {
                return found;
            }
        }
    }
    return null;
}

export function hasDirtyFieldsOutsidePromptOverrides(
    value: DirtyFieldTree,
    excludeKeys?: string[],
): boolean {
    return firstDirtyPath(value, "", excludeKeys) !== null;
}

export function findFirstDirtyFieldOutsidePromptOverrides(
    value: DirtyFieldTree,
    prefix = "",
    excludeKeys?: string[],
): string | null {
    return firstDirtyPath(value, prefix, excludeKeys);
}

export function shouldBlockCodeReviewLayoutNavigation({
    dirtyFields,
    formIsSubmitting,
}: {
    dirtyFields: DirtyFieldTree;
    formIsSubmitting: boolean;
}): boolean {
    return (
        hasDirtyFieldsOutsidePromptOverrides(dirtyFields, [
            "v2PromptOverrides",
        ]) || formIsSubmitting
    );
}
