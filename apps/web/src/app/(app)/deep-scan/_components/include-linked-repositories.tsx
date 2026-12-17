"use client";

import { useId } from "react";
import { Switch } from "@components/ui/switch";
import { isTeamsOrEnterprisePlan } from "src/features/ee/byok/_utils";
import { useSubscriptionContext } from "src/features/ee/subscription/_providers/subscription-context";

export const IncludeLinkedRepositories = ({
    code,
    checked,
    disabled,
    onChange,
}: {
    code: boolean;
    checked: boolean;
    disabled: boolean;
    onChange: (checked: boolean) => void;
}) => {
    const id = useId();
    const { license } = useSubscriptionContext();
    if (!isTeamsOrEnterprisePlan(license)) return null;
    return (
        <div className="flex items-center gap-2.5">
            <Switch
                id={id}
                size="sm"
                checked={checked}
                disabled={disabled}
                onCheckedChange={onChange}
            />
            <label
                htmlFor={id}
                className="text-text-secondary cursor-pointer text-sm">
                {code
                    ? "Compare contracts across linked repositories"
                    : "Include linked repositories in inventory"}
            </label>
        </div>
    );
};
