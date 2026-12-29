import React, { useState } from "react";
import { Plus, X } from "lucide-react";

import { Badge } from "./badge";
import { Button } from "./button";
import { Input } from "./input";

const DEFAULT_MAX_LENGTH = 100;

const maxLengthMessage = (maxLength: number) =>
    `${maxLength} characters maximum per item.`;

/**
 * react-hook-form `validate` rule for a tag list: the input only stops new
 * tags, so a value that is already stored (or set some other way) over the
 * limit still has to block the save.
 */
export const validateTagMaxLength =
    (maxLength: number = DEFAULT_MAX_LENGTH) =>
    (tags: string[] | undefined): true | string =>
        tagMaxLengthError(tags, maxLength) ?? true;

/**
 * The same message for display. A value stored over the limit makes the form
 * invalid on load without recording a field error (that only happens on
 * submit, which a disabled Save never runs), so the field shows this too.
 */
export const tagMaxLengthError = (
    tags: string[] | undefined,
    maxLength: number = DEFAULT_MAX_LENGTH,
): string | null => {
    const tooLong = tags?.find((tag) => tag.length > maxLength);
    return tooLong === undefined
        ? null
        : `"${tooLong.slice(0, 20)}..." is too long. ${maxLengthMessage(maxLength)}`;
};

interface TagInputProps {
    tags: string[] | undefined;
    disabled?: boolean;
    /** Block new values but keep removing them, for a list that may only shrink. */
    addDisabled?: boolean;
    id?: string;
    maxTags?: number;
    /** Characters allowed per tag. Defaults to 100. */
    maxLength?: number;
    /** Treat "WIP" as a duplicate of "wip", for fields matched without case. */
    caseInsensitive?: boolean;
    /**
     * Add the typed text when the input loses focus, so a value typed and
     * followed by a click on Save is kept instead of dropped.
     */
    commitOnBlur?: boolean;
    onTagsChange: (tags: string[]) => void;
    placeholder?: string;
}

const TagInput: React.FC<TagInputProps> = ({
    tags = [],
    onTagsChange,
    disabled,
    addDisabled = false,
    id,
    maxTags,
    maxLength = DEFAULT_MAX_LENGTH,
    caseInsensitive = false,
    commitOnBlur = false,
    placeholder = "Press Enter to add a new value",
}) => {
    const [inputValue, setInputValue] = useState("");
    const [error, setError] = useState<string | null>(null);
    const cannotAdd =
        addDisabled || (maxTags !== undefined && tags.length >= maxTags);

    const normalize = (value: string) =>
        caseInsensitive ? value.toLowerCase() : value;

    const addTag = (tag: string) => {
        const trimmed = tag.trim();
        if (cannotAdd || trimmed === "") return;

        if (trimmed.length > maxLength) {
            // Keep the text so it can be shortened instead of retyped.
            setError(maxLengthMessage(maxLength));
            return;
        }

        if (
            tags.some((existing) => normalize(existing) === normalize(trimmed))
        ) {
            // Nothing is lost by clearing: the value is already in the list.
            // Leaving it there made the next keystrokes append to it.
            setInputValue("");
            setError(`"${trimmed}" is already in the list.`);
            return;
        }

        onTagsChange([...tags, trimmed]);
        setInputValue("");
        setError(null);
    };

    const removeTag = (tagToRemove: string) => {
        onTagsChange(tags.filter((tag) => tag !== tagToRemove));
    };

    return (
        <div className="flex flex-col gap-2">
            <div className="relative">
                <Input
                    id={id}
                    type="text"
                    disabled={disabled || cannotAdd}
                    value={inputValue}
                    maxLength={maxLength}
                    placeholder={placeholder}
                    error={error ?? undefined}
                    aria-invalid={!!error}
                    aria-describedby={error && id ? `${id}-error` : undefined}
                    onChange={(e) => {
                        setInputValue(e.target.value);
                        setError(null);
                    }}
                    onBlur={() => {
                        if (commitOnBlur) addTag(inputValue);
                    }}
                    onKeyDown={(e) => {
                        if (e.key === "Enter") {
                            e.preventDefault();
                            addTag(inputValue);
                        }
                    }}
                />

                {inputValue && !cannotAdd && (
                    <Badge
                        className="absolute top-1/2 right-2 -translate-y-1/2"
                        leftIcon={<Plus className="size-3" />}
                        onClick={() => {
                            addTag(inputValue);
                        }}>
                        Add item
                    </Badge>
                )}
            </div>

            {error && (
                <span
                    id={id ? `${id}-error` : undefined}
                    role="alert"
                    className="text-danger text-[13px] leading-none">
                    {error}
                </span>
            )}

            {tags.length > 0 && (
                <div className="flex flex-wrap gap-2">
                    {tags?.map((tag) => (
                        // A real button: a Badge renders a span, which a
                        // keyboard or a screen reader cannot use to remove.
                        <Button
                            key={tag}
                            type="button"
                            size="xs"
                            variant="helper"
                            disabled={disabled}
                            className="max-w-full"
                            aria-label={`Remove ${tag}`}
                            onClick={() => removeTag(tag)}>
                            <span className="min-w-0 wrap-anywhere">{tag}</span>
                            <X className="text-danger -mr-1 h-4 w-4 shrink-0" />
                        </Button>
                    ))}
                </div>
            )}
        </div>
    );
};

export default TagInput;
