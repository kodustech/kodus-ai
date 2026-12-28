/**
 * Whether the provider answered about the repository it was asked about. A
 * lookup by name can land on another repository (a Bitbucket Data Center slug
 * repeats across projects, a renamed GitHub repository can have its old name
 * reused), so a state read for one repository must not be stored on another.
 *
 * The answer's target repository (`base.repo.id`) is compared with the stored
 * id, both as lowercase strings without braces (Bitbucket Cloud UUIDs). An
 * answer that carries no id is taken as is.
 */
export function answersForRepository(
    remote: { base?: { repo?: { id?: unknown } } } | null | undefined,
    repositoryId: string | number | null | undefined,
): boolean {
    const answered = normalize(remote?.base?.repo?.id);
    const asked = normalize(repositoryId);
    return !answered || !asked || answered === asked;
}

function normalize(id: unknown): string {
    return id == null ? '' : String(id).replace(/[{}]/g, '').toLowerCase();
}
