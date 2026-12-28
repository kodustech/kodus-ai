/**
 * Which member a Git account belongs to. Implemented by `libs/chat-channels`,
 * and only present in the processes that load it.
 */
export interface GitPeople {
    memberWith(
        organizationId: string,
        gitAccountId: string,
    ): Promise<string | null>;
}

export const GIT_PEOPLE_TOKEN = Symbol.for('GitPeople');
