"use client";

import { useId, useState } from "react";
import { Textarea } from "@components/ui/textarea";
import { ChevronDown, FileText } from "lucide-react";

const limit = 2000;
type Props = {
    value: string;
    onChange: (text: string) => void;
    disabled: boolean;
};

export function CustomInstructions(props: Props) {
    const [open, setOpen] = useState(!!props.value);
    const id = useId();
    return (
        <div className="border-card-lv3 rounded-xl border">
            <button
                type="button"
                className="flex w-full items-center gap-2 p-3 text-sm font-medium"
                aria-expanded={open}
                onClick={() => setOpen(!open)}>
                <FileText size={16} />
                Report focus
                <span className="text-text-tertiary ml-auto text-xs font-normal">
                    {props.value.trim() ? "Added" : "Optional"}
                </span>
                <ChevronDown size={16} className={open ? "rotate-180" : ""} />
            </button>
            {open && (
                <div className="flex flex-col gap-2 px-3 pb-3">
                    <p id={id} className="text-text-secondary text-xs">
                        Choose what to emphasize in the summary. This shares one
                        AI request with business policies. Report readers can
                        see this text. Leave out secrets.
                    </p>
                    <Textarea
                        aria-label="Report focus"
                        aria-describedby={id}
                        disabled={props.disabled}
                        rows={3}
                        value={props.value}
                        maxLength={limit}
                        onChange={(e) => props.onChange(e.target.value)}
                        placeholder="Summarize the most important changes for the release team."
                    />
                    <span className="text-text-tertiary text-right text-xs">
                        {props.value.length}/{limit}
                    </span>
                </div>
            )}
        </div>
    );
}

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
                        One policy per line · 400 characters each
                    </label>
                    <Textarea
                        id={id}
                        value={value}
                        rows={3}
                        aria-invalid={!!error}
                        aria-describedby={id + "-help"}
                        disabled={disabled}
                        onChange={(e) => onChange(e.target.value)}
                        placeholder="Each order must belong to the signed-in customer’s ClientID."
                    />
                    <p
                        className="text-text-secondary text-xs"
                        id={id + "-help"}>
                        {linked
                            ? "Includes available linked inventory and RabbitMQ contract reports."
                            : "Uses only the selected scope."}{" "}
                        One AI request compares each policy with sampled results
                        and lists gaps. It does not test signed-in sessions or
                        trace access across apps. Report readers can see the
                        text. Leave out secrets.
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
