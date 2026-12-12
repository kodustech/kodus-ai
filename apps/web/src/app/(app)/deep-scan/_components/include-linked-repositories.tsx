"use client";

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
    const { license } = useSubscriptionContext();
    if (!isTeamsOrEnterprisePlan(license)) return null;
    return (
        <label className="flex items-center gap-2 text-sm">
            <input
                type="checkbox"
                checked={checked}
                disabled={disabled}
                onChange={(event) => onChange(event.target.checked)}
            />
            {code
                ? "Review RabbitMQ contracts in linked repositories"
                : "Include linked repositories in this inventory"}
        </label>
    );
};
