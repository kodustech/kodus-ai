"use client";

import { Button } from "@components/ui/button";
import {
    Collapsible,
    CollapsibleContent,
    CollapsibleIndicator,
    CollapsibleTrigger,
} from "@components/ui/collapsible";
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
    useSetNoticeEvent,
    type ChatNoticeEvent,
    type ChatPlace,
} from "@services/chat-connections/notices";
import type { ChatPlatform } from "@services/chat-connections/platforms";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { apiErrorMessage } from "src/core/utils/api-error";

const TRY_AGAIN = "Something went wrong. Try again in a moment.";
const NONE = "none";
const MAIN = "main";
const MISSING: Record<ChatPlatform, string> = {
    slack: "Is a channel missing? Write /invite @Kody in it.",
    discord: "Is a channel missing? Give Kody access to it.",
};

/** What Kody tells people without being asked, and where. */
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

    const { channel, events } = notices.data;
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
                        {mayChange && ` ${MISSING[platform]}`}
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

            {channel && (
                <Collapsible>
                    <CollapsibleTrigger asChild>
                        <Button
                            size="sm"
                            variant="helper"
                            rightIcon={<CollapsibleIndicator />}>
                            Choose what arrives
                        </Button>
                    </CollapsibleTrigger>
                    <CollapsibleContent className="pt-4 pb-0">
                        <ul className="flex flex-col gap-3">
                            {events.map((event) => (
                                <EventRow
                                    key={event.event}
                                    event={event}
                                    main={channel}
                                    places={listed}
                                    disabled={!mayChange}
                                    platform={platform}
                                    teamId={teamId}
                                />
                            ))}
                        </ul>
                    </CollapsibleContent>
                </Collapsible>
            )}
        </div>
    );
}

function EventRow({
    event: { event, label, category, to, channel },
    main,
    places,
    disabled,
    platform,
    teamId,
}: {
    event: ChatNoticeEvent;
    main: ChatPlace;
    places: ChatPlace[];
    disabled: boolean;
    platform: ChatPlatform;
    teamId: string;
}) {
    const setEvent = useSetNoticeEvent(platform, teamId);
    const value = to === "channel" ? (channel?.id ?? MAIN) : to;
    const others = withPlace(places, channel).filter((p) => p.id !== main.id);

    return (
        <li className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-text-primary min-w-0 flex-1 basis-56 text-sm">
                {label} <span className="text-text-tertiary">{category}</span>
            </span>
            <Select
                value={value}
                disabled={disabled || setEvent.isPending}
                onValueChange={(chosen) =>
                    setEvent.mutate(
                        {
                            event,
                            ...(chosen === "direct" || chosen === "off"
                                ? { to: chosen }
                                : {
                                      to: "channel",
                                      ...(chosen === MAIN
                                          ? {}
                                          : { channel: chosen }),
                                  }),
                        },
                        { onError: showError },
                    )
                }>
                <SelectTrigger
                    size="sm"
                    className="w-56"
                    loading={setEvent.isPending}
                    aria-label={`Where "${label}" goes`}>
                    <SelectValue />
                </SelectTrigger>
                <SelectContent>
                    <SelectItem value="off">Off</SelectItem>
                    <SelectItem value={MAIN}>#{main.name}</SelectItem>
                    <SelectItem value="direct">Direct message</SelectItem>
                    {others.map(({ id, name }) => (
                        <SelectItem key={id} value={id}>
                            #{name}
                        </SelectItem>
                    ))}
                </SelectContent>
            </Select>
        </li>
    );
}

/** The chosen one is shown even when Kody no longer sees it. */
const withPlace = (places: ChatPlace[], chosen?: ChatPlace | null) =>
    !chosen || places.some(({ id }) => id === chosen.id)
        ? places
        : [chosen, ...places];

const showError = (error: Error) =>
    toast({
        variant: "danger",
        title: "Could not change the notifications",
        description: apiErrorMessage(error) ?? TRY_AGAIN,
    });
