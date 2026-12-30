"use client";

import type { KodyRuleConversationSource } from "@services/kodyRules/types";
import { MessageSquareIcon } from "lucide-react";
import { cn } from "src/core/utils/components";

// The API only stores http(s) links; checked again because these land in href.
const webUrl = (url?: string) =>
    url && /^https?:\/\//i.test(url) ? url : undefined;

const LINK_CLASS =
    "text-text-primary hover:text-primary-light underline-offset-2 hover:underline";

const summaryOf = (source: KodyRuleConversationSource) =>
    `Asked by ${source.requestedBy.login} in ${source.repository.name} #${source.pullRequest.number}`;

/** `login · #123`, for a row that has no room (and no place) for links. */
export const ConversationSourceShort = ({
    source,
}: {
    source: KodyRuleConversationSource;
}) => (
    <span
        className="flex min-w-0 items-center gap-1.5"
        title={summaryOf(source)}>
        <span className="max-w-32 truncate">{source.requestedBy.login}</span>
        <span aria-hidden>·</span>
        <span className="tabular-nums">#{source.pullRequest.number}</span>
    </span>
);

/** "Asked by login in owner/repo #123 · View comment", with the links it has. */
export const ConversationSourceLine = ({
    source,
    className,
}: {
    source: KodyRuleConversationSource;
    className?: string;
}) => {
    const pullRequestUrl = webUrl(source.pullRequest.url);
    const commentUrl = webUrl(source.comment.url);
    const pullRequest = `${source.repository.name} #${source.pullRequest.number}`;
    const requester = source.requestedBy;

    return (
        <span
            className={cn(
                "text-text-secondary flex min-w-0 flex-wrap items-center gap-x-1 text-xs",
                className,
            )}>
            <MessageSquareIcon className="size-3 shrink-0" aria-hidden />
            Asked by
            <span
                className="text-text-primary font-medium"
                title={requester.name || undefined}>
                {requester.login}
            </span>
            in
            {pullRequestUrl ? (
                <a
                    href={pullRequestUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={LINK_CLASS}>
                    {pullRequest}
                </a>
            ) : (
                <span className="text-text-primary">{pullRequest}</span>
            )}
            {commentUrl && (
                <>
                    <span aria-hidden>·</span>
                    <a
                        href={commentUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={LINK_CLASS}>
                        View comment
                    </a>
                </>
            )}
        </span>
    );
};
