"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@components/ui/button";
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from "@components/ui/card";
import { toast } from "@components/ui/toaster/use-toast";
import { useAsyncAction } from "@hooks/use-async-action";
import { updateAuthorFilters } from "@services/organizationParameters/fetch";
import { OrganizationParametersAutoAssignConfig } from "@services/parameters/types";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { Check, ChevronsUpDown } from "lucide-react";
import {
    Command,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList,
} from "src/core/components/ui/command";
import {
    Popover,
    PopoverContent,
    PopoverTrigger,
} from "src/core/components/ui/popover";
import { cn } from "src/core/utils/components";

import { CODE_MANAGEMENT_PLATFORMS } from "../_constants";

type OrganizationMember = {
    id: string;
    name: string;
};

type FilterMode = "ignore" | "allow";

export const IgnoredUsersCard = ({
    organizationMembers,
    autoLicenseAssignmentConfig,
    connectionId,
    connectionName,
    platformName,
}: {
    organizationMembers: OrganizationMember[];
    autoLicenseAssignmentConfig?: OrganizationParametersAutoAssignConfig;
    /** Set when the workspace has several Git connections: the lists are that connection's. */
    connectionId?: string;
    connectionName?: string;
    platformName?: string;
}) => {
    const platform = platformName
        ? CODE_MANAGEMENT_PLATFORMS[
              platformName.toLowerCase() as keyof typeof CODE_MANAGEMENT_PLATFORMS
          ]
        : undefined;
    const ownLists = connectionId
        ? autoLicenseAssignmentConfig?.connections?.[connectionId]
        : undefined;
    const lists = {
        ignoredUsers:
            (ownLists ?? autoLicenseAssignmentConfig)?.ignoredUsers ?? [],
        allowedUsers:
            (ownLists ?? autoLicenseAssignmentConfig)?.allowedUsers ?? [],
        seededBotIds:
            (ownLists ?? autoLicenseAssignmentConfig)?.seededBotIds ?? [],
    };
    const router = useRouter();
    const [open, setOpen] = useState(false);
    const [mode, setMode] = useState<FilterMode>(
        lists.allowedUsers.length > 0 ? "allow" : "ignore",
    );
    const [pendingIgnoredUsers, setPendingIgnoredUsers] = useState<string[]>(
        lists.ignoredUsers,
    );
    const [pendingAllowedUsers, setPendingAllowedUsers] = useState<string[]>(
        lists.allowedUsers,
    );

    const resetPendingUsersFromConfig = () => {
        setPendingIgnoredUsers(lists.ignoredUsers);
        setPendingAllowedUsers(lists.allowedUsers);
    };

    const canEditGitSettings = usePermission(
        Action.Update,
        ResourceType.GitSettings,
    );

    // Only this connection's lists (or the organization's) are sent; the
    // server merges them into what is stored now, so the revocation timers,
    // the bots seeded meanwhile and the other connections' lists stay.
    const saveAutoAssignConfig = (patch: {
        ignoredUsers: string[];
        allowedUsers: string[];
    }) => updateAuthorFilters({ connectionId, ...patch });

    const [handleIgnoredUsersChange, { loading: isSavingIgnoredUsers }] =
        useAsyncAction(async () => {
            try {
                await saveAutoAssignConfig({
                    ignoredUsers: mode === "ignore" ? pendingIgnoredUsers : [],
                    allowedUsers: mode === "allow" ? pendingAllowedUsers : [],
                });

                toast({
                    variant: "success",
                    title: "PR author filters updated",
                });

                setOpen(false);
                router.refresh();
            } catch {
                toast({
                    variant: "danger",
                    title: "Failed to update PR author filters",
                });
            }
        });

    const [handleResetFilters, { loading: isResettingFilters }] =
        useAsyncAction(async () => {
            try {
                await saveAutoAssignConfig({
                    ignoredUsers: [],
                    allowedUsers: [],
                });

                setPendingIgnoredUsers([]);
                setPendingAllowedUsers([]);
                setMode("ignore");

                toast({
                    variant: "success",
                    title: "PR author filters reset",
                });

                setOpen(false);
                router.refresh();
            } catch {
                toast({
                    variant: "danger",
                    title: "Failed to reset PR author filters",
                });
            }
        });

    const toggleUser = (userId: string) => {
        if (!canEditGitSettings || isResettingFilters || isSavingIgnoredUsers)
            return;

        if (mode === "ignore") {
            setPendingIgnoredUsers((current) =>
                current.includes(userId)
                    ? current.filter((id) => id !== userId)
                    : [...current, userId],
            );
        } else {
            setPendingAllowedUsers((current) =>
                current.includes(userId)
                    ? current.filter((id) => id !== userId)
                    : [...current, userId],
            );
        }
    };

    const selectedUsers =
        mode === "ignore" ? pendingIgnoredUsers : pendingAllowedUsers;

    const selectedCount = selectedUsers.filter((id) =>
        organizationMembers.some((user) => user.id === id),
    ).length;

    const modeLabel =
        mode === "ignore" ? "Excluded authors" : "Included authors";

    const selectionLabel =
        selectedCount > 0
            ? `${modeLabel} (${selectedCount} author${
                  selectedCount === 1 ? "" : "s"
              })`
            : `${modeLabel} (none)`;

    const currentEffect =
        mode === "ignore"
            ? `Currently reviewing: Everyone${
                  selectedCount > 0
                      ? ` (excluding ${selectedCount} author${selectedCount === 1 ? "" : "s"})`
                      : ""
              }`
            : `Currently reviewing: Only ${
                  selectedCount > 0 ? selectedCount : "selected"
              } author${selectedCount === 1 ? "" : "s"}`;

    return (
        <Card color="lv1" className="border-card-lv3/60 border">
            <CardHeader className="px-5 py-4">
                <div className="flex items-center gap-3">
                    {platform && (
                        <span className="bg-card-lv2 border-card-lv3/60 flex size-9 shrink-0 items-center justify-center rounded-lg border *:size-5">
                            <platform.svg />
                        </span>
                    )}
                    <div className="flex min-w-0 flex-col gap-0.5">
                        <CardTitle className="text-base font-semibold">
                            {connectionName ?? "PR author filters"}
                        </CardTitle>
                        <CardDescription>
                            Choose which pull request authors Kody reviews in{" "}
                            {connectionName
                                ? "this connection's enabled repositories."
                                : "enabled repositories."}
                        </CardDescription>
                    </div>
                </div>
            </CardHeader>

            <CardContent className="space-y-4 px-5 pb-5">
                <div className="grid gap-3 md:grid-cols-2">
                    {[
                        {
                            value: "ignore",
                            title: "Exclude PR authors",
                            description:
                                "Kody won’t review PRs opened by these authors.",
                        },
                        {
                            value: "allow",
                            title: "Only these PR authors",
                            description:
                                "Kody will review PRs opened by these authors only.",
                        },
                    ].map((option) => {
                        const isActive = mode === option.value;
                        const isDisabled =
                            !canEditGitSettings ||
                            isResettingFilters ||
                            isSavingIgnoredUsers;
                        return (
                            <button
                                key={option.value}
                                type="button"
                                onClick={() =>
                                    !isDisabled &&
                                    setMode(option.value as FilterMode)
                                }
                                disabled={isDisabled}
                                className={cn(
                                    "flex h-full cursor-pointer flex-col items-start gap-1 rounded-xl border px-4 py-3 text-left transition",
                                    "hover:bg-card-lv2/70 focus-visible:ring-ring focus-visible:ring-2 focus-visible:outline-none",
                                    isActive
                                        ? "border-primary-light bg-card-lv2"
                                        : "border-card-lv3/70 bg-background/40",
                                    isDisabled &&
                                        "cursor-not-allowed opacity-70",
                                )}>
                                <span className="text-text-primary text-sm font-semibold">
                                    {option.title}
                                </span>
                                <span className="text-text-secondary text-xs">
                                    {option.description}
                                </span>
                            </button>
                        );
                    })}
                </div>

                <Popover
                    open={open}
                    onOpenChange={(isOpen) => {
                        if (isOpen) {
                            resetPendingUsersFromConfig();
                        }
                        setOpen(isOpen);
                    }}>
                    <PopoverTrigger asChild>
                        <Button
                            variant="helper"
                            size="md"
                            role="combobox"
                            aria-expanded={open}
                            className="w-full justify-between"
                            disabled={
                                !canEditGitSettings ||
                                isResettingFilters ||
                                isSavingIgnoredUsers
                            }>
                            {selectionLabel}
                            <ChevronsUpDown className="ml-2 size-4 shrink-0 opacity-50" />
                        </Button>
                    </PopoverTrigger>
                    <PopoverContent
                        className="flex max-h-[var(--radix-popover-content-available-height)] w-[var(--radix-popover-trigger-width)] flex-col overflow-hidden p-0"
                        align="start">
                        <Command className="min-h-0 flex-1">
                            <CommandInput placeholder="Search authors..." />
                            <CommandList className="max-h-none min-h-0 flex-1">
                                <CommandEmpty>No author found.</CommandEmpty>
                                <CommandGroup>
                                    {organizationMembers.map((user) => (
                                        <CommandItem
                                            key={user.id}
                                            value={user.name}
                                            disabled={
                                                !canEditGitSettings ||
                                                isResettingFilters ||
                                                isSavingIgnoredUsers
                                            }
                                            onSelect={() =>
                                                toggleUser(user.id.toString())
                                            }>
                                            {user.name}
                                            <Check
                                                className={cn(
                                                    "mr-2 size-4",
                                                    selectedUsers.includes(
                                                        user.id.toString(),
                                                    )
                                                        ? "opacity-100"
                                                        : "opacity-0",
                                                )}
                                            />
                                        </CommandItem>
                                    ))}
                                </CommandGroup>
                            </CommandList>
                            <div className="flex shrink-0 items-center gap-2 border-t p-2">
                                <Button
                                    className="flex-1"
                                    size="sm"
                                    variant="cancel"
                                    onClick={handleResetFilters}
                                    loading={isResettingFilters}
                                    disabled={
                                        !canEditGitSettings ||
                                        isSavingIgnoredUsers
                                    }>
                                    Reset
                                </Button>
                                <Button
                                    className="flex-1"
                                    size="sm"
                                    variant="primary"
                                    onClick={handleIgnoredUsersChange}
                                    loading={isSavingIgnoredUsers}
                                    disabled={
                                        !canEditGitSettings ||
                                        isResettingFilters
                                    }>
                                    Apply
                                </Button>
                            </div>
                        </Command>
                    </PopoverContent>
                </Popover>

                <p className="text-text-tertiary text-xs">{currentEffect}</p>
            </CardContent>
        </Card>
    );
};
