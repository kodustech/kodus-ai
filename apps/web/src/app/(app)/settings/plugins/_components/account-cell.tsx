"use client";

import { useState } from "react";
import { Button } from "@components/ui/button";
import {
    Command,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList,
} from "@components/ui/command";
import {
    Popover,
    PopoverContent,
    PopoverTrigger,
} from "@components/ui/popover";
import { toast } from "@components/ui/toaster/use-toast";
import { useDebounce } from "@hooks/use-debounce";
import { useChatConnection } from "@services/chat-connections/hooks";
import {
    useAccounts,
    useChooseAccount,
    type AccountSource,
    type Person,
    type PersonAccount,
} from "@services/chat-connections/people";
import { CHAT_PLATFORMS } from "@services/chat-connections/platforms";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { ChevronsUpDown } from "lucide-react";
import { apiErrorMessage } from "src/core/utils/api-error";
import { cn } from "src/core/utils/components";

export const SOURCE_NAMES: Record<AccountSource, string> = {
    git: "Git",
    slack: CHAT_PLATFORMS.slack.name,
    discord: CHAT_PLATFORMS.discord.name,
};

/** How Kodus knows, for whoever wonders. */
const HOW: Record<NonNullable<PersonAccount["knownBy"]>, string> = {
    connected: "Connected by them",
    email: "Same email",
    chosen: "Chosen by an owner",
};

/** Who a member is in one place, and how to say it is someone else. */
export function AccountCell({
    teamId,
    person,
    of: { source, account, knownBy, suggestion },
}: {
    teamId: string;
    person: Person;
    of: PersonAccount;
}) {
    const mayChange = usePermission(
        Action.Update,
        ResourceType.OrganizationSettings,
    );
    const [open, setOpen] = useState(false);
    const choose = useChooseAccount(teamId);
    const label = `${person.name} in ${SOURCE_NAMES[source]}`;

    const save = (accountId: string | null) => {
        setOpen(false);
        choose.mutate(
            { userId: person.userId, source, accountId },
            {
                onError: (error) =>
                    toast({
                        variant: "danger",
                        title: "Not saved",
                        description:
                            apiErrorMessage(error) ?? "Try again in a moment.",
                    }),
            },
        );
    };

    // Theirs to change: it also lets them ask Kody for things there.
    if (!mayChange || knownBy === "connected") {
        return account ? (
            <Known name={account.name} how={knownBy && HOW[knownBy]} />
        ) : (
            <span className="text-text-tertiary text-sm">Not found</span>
        );
    }

    if (suggestion) {
        return (
            <div className="flex items-center justify-between gap-2">
                <Known name={suggestion.name} how="Is it them?" />
                <div className="flex shrink-0 gap-1">
                    <Button
                        size="xs"
                        variant="helper"
                        loading={choose.isPending}
                        aria-label={`Yes, ${label} is ${suggestion.name}`}
                        onClick={() => save(suggestion.id)}>
                        Yes
                    </Button>
                    <Picker
                        {...{ teamId, source, label, open, setOpen, save }}
                        trigger={
                            <Button
                                size="xs"
                                variant="cancel"
                                aria-label={`Choose another for ${label}`}>
                                Other
                            </Button>
                        }
                    />
                </div>
            </div>
        );
    }

    return (
        <Picker
            {...{ teamId, source, label, open, setOpen, save }}
            chosen={knownBy === "chosen"}
            trigger={
                <button
                    type="button"
                    aria-label={`${label}: ${account?.name ?? "not found, choose"}`}
                    disabled={choose.isPending}
                    className="hover:bg-card-lv2 -mx-2 flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-left transition-colors disabled:opacity-50">
                    {account ? (
                        <Known
                            name={account.name}
                            how={knownBy && HOW[knownBy]}
                        />
                    ) : (
                        <span className="text-text-tertiary text-sm">
                            Choose
                        </span>
                    )}
                    <ChevronsUpDown className="text-text-tertiary size-4 shrink-0" />
                </button>
            }
        />
    );
}

function Known({ name, how }: { name: string; how?: string }) {
    return (
        <span className="flex min-w-0 flex-col">
            <span
                className="text-text-primary max-w-44 truncate text-sm"
                title={name}>
                {name}
            </span>
            {how && <span className="text-text-secondary text-xs">{how}</span>}
        </span>
    );
}

function Picker({
    teamId,
    source,
    label,
    open,
    setOpen,
    save,
    chosen,
    trigger,
}: {
    teamId: string;
    source: AccountSource;
    label: string;
    open: boolean;
    setOpen: (open: boolean) => void;
    save: (accountId: string | null) => void;
    /** An owner chose the one there, so it can be undone. */
    chosen?: boolean;
    trigger: React.ReactElement;
}) {
    const [text, setText] = useState("");
    const name = useDebounce(text.trim(), 300);
    const accounts = useAccounts(teamId, source, name, open);
    // By its name: the person may be only in another server.
    const chat = useChatConnection(
        source === "git" ? "slack" : source,
        source === "git" ? "" : teamId,
    );
    const place =
        (source !== "git" && chat.data?.workspace?.name) ||
        SOURCE_NAMES[source];
    // Discord lists nobody: it only answers to a name.
    const waitsForName = source === "discord" && !name;

    return (
        <Popover
            open={open}
            onOpenChange={(next) => {
                setText("");
                setOpen(next);
            }}>
            <PopoverTrigger asChild>{trigger}</PopoverTrigger>
            <PopoverContent className="w-72 p-0" align="start">
                <Command shouldFilter={false} label={label}>
                    <CommandInput
                        value={text}
                        onValueChange={setText}
                        placeholder={`Find in ${SOURCE_NAMES[source]}`}
                    />
                    <CommandList
                        className={cn(
                            "max-h-64 overflow-y-auto",
                            accounts.isPlaceholderData && "opacity-60",
                        )}>
                        <CommandEmpty className="text-text-secondary px-4 py-6 text-center text-sm">
                            {waitsForName
                                ? "Write how their name begins."
                                : accounts.isError
                                  ? "Could not read them. Try again."
                                  : accounts.isLoading ||
                                      accounts.isPlaceholderData ||
                                      name !== text.trim()
                                    ? "Looking..."
                                    : `Nobody in ${place} has a name ${source === "discord" ? "that begins like this" : "like this"}.`}
                        </CommandEmpty>
                        <CommandGroup>
                            {!waitsForName &&
                                accounts.data?.map((account) => (
                                    <CommandItem
                                        key={account.id}
                                        value={account.id}
                                        onSelect={() => save(account.id)}>
                                        <span className="truncate">
                                            {account.name}
                                        </span>
                                    </CommandItem>
                                ))}
                            {chosen && (
                                <CommandItem
                                    value="undo-choice"
                                    className="text-danger"
                                    onSelect={() => save(null)}>
                                    Undo this choice
                                </CommandItem>
                            )}
                        </CommandGroup>
                    </CommandList>
                </Command>
            </PopoverContent>
        </Popover>
    );
}
