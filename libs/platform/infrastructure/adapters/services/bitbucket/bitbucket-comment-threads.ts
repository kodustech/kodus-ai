import type { ReviewThreadPerson } from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';

// The SDK's `PullrequestComment` declares every field optional; the API
// always sends an id.
type BitbucketComment = {
    id?: number | string;
    parent?: { id?: number | string } | null;
    created_on?: string;
    replies?: BitbucketComment[];
    [key: string]: unknown;
};

/**
 * Sets `replies` on each Bitbucket comment. An intermediate reply lists its
 * direct children; a thread's root lists every comment under it, replies to
 * replies included, in creation order. Bitbucket nests replies without limit,
 * and feedback or a conversation under Kody's prompt reply belongs to the
 * finding's thread. Order of the input does not matter.
 */
export function attachRepliesToComments<T extends BitbucketComment>(
    comments: T[],
): Array<T & { replies: T[] }> {
    const byId = new Map<string, T & { replies: T[] }>();
    for (const comment of comments) {
        byId.set(String(comment.id), Object.assign(comment, { replies: [] as T[] }));
    }

    const rootOf = (comment: T): (T & { replies: T[] }) | undefined => {
        let current = comment;
        const seen = new Set<string>();
        while (current.parent && byId.has(String(current.parent.id))) {
            if (seen.has(String(current.id))) return undefined;
            seen.add(String(current.id));
            current = byId.get(String(current.parent.id));
        }
        return current === comment ? undefined : byId.get(String(current.id));
    };

    const time = (x: T) => new Date(x.created_on ?? 0).getTime();
    const ordered = [...byId.values()].sort((a, b) => time(a) - time(b));

    for (const comment of ordered) {
        const parent = comment.parent
            ? byId.get(String(comment.parent.id))
            : undefined;
        if (!parent) continue;
        const root = rootOf(comment);
        if (root && root !== parent) root.replies.push(comment);
        parent.replies.push(comment);
    }

    return comments as Array<T & { replies: T[] }>;
}

/** A Data Center user, as comments and activities name one. */
export type DataCenterUser = {
    name?: string;
    slug?: string;
    id?: number;
    displayName?: string;
    [key: string]: unknown;
};

/** A Data Center pull request comment, as the activities endpoint returns it. */
export type DataCenterComment = {
    id?: number | string;
    text?: string;
    author?: DataCenterUser;
    parent?: { id?: number | string } | null;
    comments?: DataCenterComment[];
    [key: string]: unknown;
};

/**
 * A Data Center user by `name`, the username getListMembers lists them
 * under; the numeric `id` is not in that list.
 */
export function dataCenterPerson(
    user: DataCenterUser | null | undefined,
): ReviewThreadPerson | undefined {
    return user?.name ? { id: user.name, handle: user.name } : undefined;
}

/**
 * Every reply of each root comment, at any depth, by the root's id. Data
 * Center nests a thread's replies under the root comment, a reply to a reply
 * under its parent, and may also add each reply as its own activity, which
 * names its parent.
 */
export function dataCenterRepliesByRoot(
    comments: DataCenterComment[],
): Map<string, DataCenterComment[]> {
    const descendants = (comment: DataCenterComment): DataCenterComment[] =>
        (comment?.comments ?? []).flatMap((reply) => [
            reply,
            ...descendants(reply),
        ]);

    const parentOf = new Map<string, string>();
    comments.forEach((comment) => {
        if (comment?.parent?.id != null)
            parentOf.set(String(comment.id), String(comment.parent.id));
        descendants(comment).forEach((reply) =>
            parentOf.set(
                String(reply.id),
                String(reply?.parent?.id ?? comment.id),
            ),
        );
    });
    const rootOf = (id: string) => {
        const seen = new Set<string>();
        while (parentOf.has(id) && !seen.has(id)) {
            seen.add(id);
            id = parentOf.get(id);
        }
        return id;
    };

    const replies = new Map<string, Map<string, DataCenterComment>>();
    const addReply = (reply: DataCenterComment) => {
        const root = rootOf(String(reply.id));
        if (root === String(reply.id)) return;
        if (!replies.has(root)) replies.set(root, new Map());
        replies.get(root).set(String(reply.id), reply);
    };
    comments.forEach((comment) => {
        addReply(comment);
        descendants(comment).forEach(addReply);
    });

    return new Map(
        [...replies].map(([root, byId]) => [root, [...byId.values()]]),
    );
}
