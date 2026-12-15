"use client";

import { useState } from "react";
import {
    DEFAULT_SUITE_CI_EVENTS,
    SUITE_CI_EVENTS,
    type SuiteCiEvent,
} from "@libs/runtime/contracts/suite-ci-events";

const labels: Record<SuiteCiEvent, string> = {
    opened: "PR opened",
    reopened: "PR reopened",
    ready_for_review: "Ready for review",
    synchronize: "New commits pushed",
    approved: "Current commit approved on GitHub",
};

export function SuiteCiEvents({
    events,
    disabled,
    savePatch,
}: {
    events?: SuiteCiEvent[];
    disabled: boolean;
    savePatch: (
        patch: { suiteCiEvents: SuiteCiEvent[] },
        rollback: () => void,
    ) => void;
}) {
    const [selected, setSelected] = useState<SuiteCiEvent[]>(
        events ?? [...DEFAULT_SUITE_CI_EVENTS],
    );
    function toggle(event: SuiteCiEvent) {
        const next = SUITE_CI_EVENTS.filter((item) =>
            item === event ? !selected.includes(item) : selected.includes(item),
        );
        if (disabled || !next.length) return;
        setSelected(next);
        savePatch({ suiteCiEvents: next }, () => setSelected(selected));
    }

    return (
        <fieldset disabled={disabled} className="flex flex-col gap-2 py-3">
            <legend className="text-sm font-medium">
                Run on any of these events
            </legend>
            {SUITE_CI_EVENTS.map((event) => (
                <label key={event} className="flex items-center gap-2 text-sm">
                    <input
                        type="checkbox"
                        checked={selected.includes(event)}
                        disabled={
                            selected.length === 1 && selected.includes(event)
                        }
                        onChange={() => toggle(event)}
                    />
                    {labels[event]}
                </label>
            ))}
            <p className="text-text-secondary text-xs">
                Choose at least one. To wait for approval, select only approval.
                Drafts are skipped.
            </p>
        </fieldset>
    );
}
