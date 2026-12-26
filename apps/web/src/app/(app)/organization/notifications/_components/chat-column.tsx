"use client";

import {
    Select,
    SelectContent,
    SelectItem,
    SelectSeparator,
    SelectTrigger,
    SelectValue,
} from "@components/ui/select";
import { useChatConnection } from "@services/chat-connections/hooks";
import {
    useChatNotices,
    useChatPlaces,
    type ChatNoticeEvent,
    type ChatPlace,
} from "@services/chat-connections/notices";
import { withPlace } from "@services/chat-connections/place-options";
import {
    CHAT_PLATFORMS,
    HOW_TO_LIST_A_CHANNEL,
    type ChatPlatform,
} from "@services/chat-connections/platforms";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { cn } from "src/core/utils/components";

const MAIN = "main";

export interface ChatColumn {
    platform: ChatPlatform;
    name: string;
    /** Where notices go unless one says otherwise. */
    main: ChatPlace;
    events: ChatNoticeEvent[];
    places: ChatPlace[];
    readOnly: boolean;
}

/** "off", "direct", "main" or the id of another channel. */
export const destinationOf = ({ to, channel }: ChatNoticeEvent): string =>
    to === "channel" ? (channel?.id ?? MAIN) : to;

export const toChange = (
    destination: string,
): { to: ChatNoticeEvent["to"]; channel?: string } => {
    if (destination === "off" || destination === "direct") {
        return { to: destination };
    }
    return destination === MAIN
        ? { to: "channel" }
        : { to: "channel", channel: destination };
};

const listOf = (names: string[]) => new Intl.ListFormat("en").format(names);

/** One column per platform that has a channel for notifications. */
export function useChatColumns(teamId: string) {
    const all = [useChat("slack", teamId), useChat("discord", teamId)];
    return {
        loading: all.some(({ loading }) => loading),
        columns: all.flatMap(({ column }) => column ?? []),
        /** Connected, but nobody chose where notices go. */
        withoutChannel: all.flatMap(({ withoutChannel }) =>
            withoutChannel ? [withoutChannel] : [],
        ),
        failed: all.flatMap(({ failed }) => failed ?? []),
    };
}

function useChat(platform: ChatPlatform, teamId: string) {
    const { name } = CHAT_PLATFORMS[platform];
    const mayRead = usePermission(
        Action.Read,
        ResourceType.OrganizationSettings,
    );
    const mayChange = usePermission(
        Action.Update,
        ResourceType.OrganizationSettings,
    );
    const connection = useChatConnection(platform, teamId);
    const connected = mayRead && Boolean(connection.data?.workspace);
    const notices = useChatNotices(platform, teamId, connected);
    const main = connected ? notices.data?.channel : undefined;
    // Not waited for: the platform may be slow to list them.
    const places = useChatPlaces(platform, teamId, mayChange && Boolean(main));

    const column: ChatColumn | undefined = main
        ? {
              platform,
              name,
              main,
              events: notices.data!.events,
              places: places.data ?? [],
              readOnly: !mayChange,
          }
        : undefined;
    return {
        loading: connection.isLoading || notices.isLoading,
        column,
        withoutChannel: connected && notices.data && !main ? name : undefined,
        failed: connected && notices.isError ? name : undefined,
    };
}

export function ChatDestination({
    column: { platform, name, main, places, readOnly },
    event,
    audience,
    value,
    onChange,
}: {
    column: ChatColumn;
    event: ChatNoticeEvent;
    /** The roles it is for, as people read them. */
    audience: string[];
    value: string;
    onChange: (destination: string) => void;
}) {
    const others = withPlace(places, event.channel).filter(
        ({ id }) => id !== main.id,
    );
    const chosen =
        value === MAIN ? main : others.find(({ id }) => id === value);
    return (
        <Select value={value} disabled={readOnly} onValueChange={onChange}>
            <SelectTrigger
                size="sm"
                className={cn(
                    // A channel's name can be long.
                    "w-full [&_span]:min-w-0 [&_span]:truncate [&_svg]:shrink-0",
                    value === "off" && "text-text-tertiary",
                )}
                title={chosen && `#${chosen.name}`}
                aria-label={`${name} for ${event.label}`}>
                <SelectValue />
            </SelectTrigger>
            <SelectContent align="end" className="w-72">
                <SelectItem value="off">Off</SelectItem>
                <SelectItem
                    value="direct"
                    description={`In private, to ${listOf([
                        ...audience.map((role) => `${role.toLowerCase()}s`),
                        audience.length
                            ? "anyone involved"
                            : "the people involved",
                    ])}`}>
                    Direct message
                </SelectItem>
                <SelectSeparator />
                <SelectItem value={MAIN} description="Main channel">
                    #{main.name}
                </SelectItem>
                {others.map(({ id, name }) => (
                    <SelectItem key={id} value={id}>
                        #{name}
                    </SelectItem>
                ))}
                <p className="text-text-tertiary px-6 py-2 text-xs text-pretty">
                    {HOW_TO_LIST_A_CHANNEL[platform]}
                </p>
            </SelectContent>
        </Select>
    );
}
