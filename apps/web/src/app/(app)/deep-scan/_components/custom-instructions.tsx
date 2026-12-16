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
                Custom instructions
                <span className="text-text-tertiary ml-auto text-xs font-normal">
                    {props.value.trim() ? "Added" : "Optional"}
                </span>
                <ChevronDown size={16} className={open ? "rotate-180" : ""} />
            </button>
            {open && (
                <div className="flex flex-col gap-2 px-3 pb-3">
                    <p id={id} className="text-text-secondary text-xs">
                        One extra AI request summarizes a sample of existing
                        results. It won’t change scan coverage. Report readers
                        can see your instructions. Leave out secrets.
                    </p>
                    <Textarea
                        aria-label="Report focus"
                        aria-describedby={id}
                        disabled={props.disabled}
                        rows={3}
                        value={props.value}
                        maxLength={limit}
                        onChange={(e) => props.onChange(e.target.value)}
                        placeholder="Summarize what the report says about tenant isolation and what remains unverified."
                    />
                    <span className="text-text-tertiary text-right text-xs">
                        {props.value.length}/{limit}
                    </span>
                </div>
            )}
        </div>
    );
}
