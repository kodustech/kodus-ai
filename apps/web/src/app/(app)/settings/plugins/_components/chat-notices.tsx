"use client";

import { Link } from "@components/ui/link";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@components/ui/select";
import { toast } from "@components/ui/toaster/use-toast";
import {
    useChatNotices,
    useChatPlaces,
    useSetNoticeChannel,
} from "@services/chat-connections/notices";
import { withPlace } from "@services/chat-connections/place-options";
import {
    HOW_TO_LIST_A_CHANNEL,
    type ChatPlatform,
} from "@services/chat-connections/platforms";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { apiErrorMessage } from "src/core/utils/api-error";

const TRY_AGAIN = "Something went wrong. Try again in a moment.";
const NONE = "none";

/** The channel where Kody tells people things without being asked. */
export function ChatNotices({
    platform,
    teamId,
}: {
    platform: ChatPlatform;
    teamId: string;
}) {
    const mayRead = usePermission(
        Action.Read,
        ResourceType.OrganizationSettings,
    );
    const mayChange = usePermission(
        Action.Update,
        ResourceType.OrganizationSettings,
    );
    const notices = useChatNotices(platform, teamId, mayRead);
    const places = useChatPlaces(platform, teamId, mayChange);
    const setChannel = useSetNoticeChannel(platform, teamId);

    if (!mayRead) return null;
    const problem = notices.error ?? places.error;
    if (problem) {
        return (
            <p role="alert" className="text-danger text-sm">
                {apiErrorMessage(problem) ?? TRY_AGAIN}
            </p>
        );
    }
    if (!notices.data) return null;

    const { channel } = notices.data;
    // Until the first answer nothing is known to be missing.
    const lost =
        channel && places.data && !places.data.some((p) => p.id === channel.id);
    const listed = withPlace(places.data ?? [], channel);

    return (
        <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex min-w-0 flex-1 basis-64 flex-col gap-1">
                    <span className="text-text-primary text-sm font-semibold">
                        Notifications
                    </span>
                    <span className="text-text-secondary text-sm text-pretty">
                        {channel
                            ? "Reply to one to ask Kody about it."
                            : "Choose a channel and Kody warns your team there when a review fails or finds a critical problem."}
                        {mayChange && ` ${HOW_TO_LIST_A_CHANNEL[platform]}`}
                        {channel && (
                            <>
                                {" "}
                                <Link href="/organization/notifications">
                                    Choose what arrives
                                </Link>
                            </>
                        )}
                    </span>
                </div>
                <Select
                    value={channel?.id ?? NONE}
                    disabled={!mayChange || setChannel.isPending}
                    onValueChange={(id) =>
                        setChannel.mutate(id === NONE ? null : id, {
                            onError: showError,
                        })
                    }>
                    <SelectTrigger
                        size="md"
                        className="w-56"
                        loading={setChannel.isPending}
                        aria-label="Channel for notifications">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem value={NONE}>No notifications</SelectItem>
                        {listed.map(({ id, name }) => (
                            <SelectItem key={id} value={id}>
                                #{name}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            </div>

            {lost && (
                <p role="alert" className="text-danger text-sm">
                    Kody no longer sees #{channel.name}, so notifications are
                    not arriving. Bring it back there or choose another channel.
                </p>
            )}
        </div>
    );
}

const showError = (error: Error) =>
    toast({
        variant: "danger",
        title: "Could not change the notifications",
        description: apiErrorMessage(error) ?? TRY_AGAIN,
    });
