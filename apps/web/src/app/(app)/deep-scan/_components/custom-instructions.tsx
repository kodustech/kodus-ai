"use client";

import { useId, useState } from "react";
import { Textarea } from "@components/ui/textarea";
import { ChevronDown, FileText } from "lucide-react";

type Props = {
    value: string;
    onChange: (text: string) => void;
    disabled: boolean;
};

export const policyLines = (value: string) =>
    value
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
export function policyError(lines: string[]) {
    if (lines.length > 3) return "Use up to three policies.";
    if (lines.some((s) => s.length > 400))
        return "Limit each policy to 400 characters.";
    if (new Set(lines.map((s) => s.toLowerCase())).size !== lines.length)
        return "Each policy must be unique.";
}
export function BusinessPolicies({
    value,
    onChange,
    disabled,
    linked,
}: Props & { linked: boolean }) {
    const [open, setOpen] = useState(!!value);
    const id = useId();
    const lines = policyLines(value);
    const error = policyError(lines);
    return (
        <div className="border-card-lv3 rounded-xl border">
            <button
                type="button"
                className="flex w-full items-center gap-2 p-3 text-sm font-medium"
                aria-expanded={open}
                onClick={() => setOpen(!open)}>
                <FileText size={16} />
                Business policies
                <span className="text-text-tertiary ml-auto text-xs font-normal">
                    {lines.length ? lines.length + " of 3" : "Optional"}
                </span>
                <ChevronDown size={16} className={open ? "rotate-180" : ""} />
            </button>
            {open && (
                <div className="flex flex-col gap-2 px-3 pb-3">
                    <label className="text-text-secondary text-xs" htmlFor={id}>
                        Up to 3 policies · One per line · 400 characters each
                    </label>
                    <Textarea
                        id={id}
                        value={value}
                        rows={3}
                        className="resize-y px-3 py-2"
                        aria-invalid={!!error}
                        aria-describedby={id + "-help"}
                        disabled={disabled}
                        onChange={(e) => onChange(e.target.value)}
                        placeholder="Example: All services must use Node.js 24."
                    />
                    <p
                        className="text-text-secondary text-xs"
                        id={id + "-help"}>
                        {linked
                            ? "AI compares each policy with sampled results from this and linked repositories."
                            : "AI compares each policy with a sample of scan results."}{" "}
                        Visible to report readers. Leave out secrets.
                    </p>
                </div>
            )}
            {error && (
                <p className="text-danger px-3 pb-3 text-xs" role="alert">
                    {error}
                </p>
            )}
        </div>
    );
}
