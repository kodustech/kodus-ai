"use client";

import { useState, type ReactNode } from "react";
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
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { cn } from "src/core/utils/components";

export type RepositoryOption = {
    id: string;
    /** "owner/name"; the owner renders dimmed. */
    fullName: string;
};

const Name = ({ fullName }: { fullName: string }) => {
    const slash = fullName.lastIndexOf("/");
    if (slash < 0) return <>{fullName}</>;
    return (
        <>
            <span className="text-text-secondary">
                {fullName.slice(0, slash + 1)}
            </span>
            {fullName.slice(slash + 1)}
        </>
    );
};

/**
 * A repository picked by typing part of its name, as in the other repository
 * pickers of the app. With `allLabel`, an empty value means every repository
 * and the first option clears the pick.
 */
export const RepositoryCombobox = ({
    id,
    options,
    value,
    onChange,
    placeholder,
    allLabel,
    loading,
    disabled,
    size = "md",
    className,
    icon,
}: {
    id?: string;
    options: RepositoryOption[];
    value: string;
    onChange: (id: string) => void;
    placeholder: string;
    allLabel?: string;
    loading?: boolean;
    disabled?: boolean;
    size?: "sm" | "md";
    className?: string;
    icon?: ReactNode;
}) => {
    const [open, setOpen] = useState(false);
    const selected = options.find((o) => o.id === value);

    const pick = (next: string) => {
        onChange(next);
        setOpen(false);
    };

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <Button
                    id={id}
                    type="button"
                    size={size}
                    variant="helper"
                    role="combobox"
                    aria-label={
                        id
                            ? undefined
                            : (selected?.fullName ?? allLabel ?? placeholder)
                    }
                    aria-expanded={open}
                    loading={loading}
                    disabled={disabled}
                    leftIcon={icon}
                    rightIcon={<ChevronDownIcon />}
                    className={cn("justify-between text-left", className)}>
                    <span className="min-w-0 flex-1 truncate font-normal">
                        {selected ? (
                            <Name fullName={selected.fullName} />
                        ) : (
                            <span className="text-text-secondary">
                                {allLabel ?? placeholder}
                            </span>
                        )}
                    </span>
                </Button>
            </PopoverTrigger>

            <PopoverContent
                align="start"
                className="w-(--radix-popover-trigger-width) min-w-72 p-0">
                <Command>
                    <CommandInput placeholder="Search repositories..." />
                    <CommandList
                        className="max-h-64 overflow-y-auto"
                        onWheel={(e) => e.stopPropagation()}>
                        <CommandEmpty>No repository found.</CommandEmpty>
                        <CommandGroup>
                            {allLabel && (
                                <CommandItem
                                    value={allLabel}
                                    onSelect={() => pick("")}>
                                    <span className="flex-1">{allLabel}</span>
                                    {!value && (
                                        <CheckIcon className="text-primary-light -mr-2 size-5" />
                                    )}
                                </CommandItem>
                            )}
                            {options.map((option) => (
                                <CommandItem
                                    key={option.id}
                                    value={`${option.fullName} ${option.id}`}
                                    onSelect={() => pick(option.id)}>
                                    <span className="min-w-0 flex-1 truncate">
                                        <Name fullName={option.fullName} />
                                    </span>
                                    {value === option.id && (
                                        <CheckIcon className="text-primary-light -mr-2 size-5" />
                                    )}
                                </CommandItem>
                            ))}
                        </CommandGroup>
                    </CommandList>
                </Command>
            </PopoverContent>
        </Popover>
    );
};
