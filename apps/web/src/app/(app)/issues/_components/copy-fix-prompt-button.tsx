"use client";

import { useState } from "react";
import { Button } from "@components/ui/button";
import { toast } from "@components/ui/toaster/use-toast";
import {
    FixPromptSelectionTooLarge,
    getIssuesFixPrompt,
} from "@services/issues/fetch";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useFeatureFlags } from "src/app/(app)/settings/_components/context";
import { copySelectedText } from "src/core/utils/clipboard";

/**
 * Copies a prompt that hands the given issues to the developer's own coding
 * agent (Claude Code, Cursor, Codex); the API builds it. The request runs
 * inside a ClipboardItem so the browser still counts the copy as part of the
 * click; where that is missing, the text is copied once it arrives.
 *
 * Part of the deep scan's private alpha: it renders nothing for an
 * organization without it, whose fix-prompt requests the API refuses.
 */
export const CopyFixPromptButton = ({
    ids,
    getPrompt = getIssuesFixPrompt,
    label = "Copy fix prompt",
    size = "xs",
}: {
    ids: string[];
    getPrompt?: typeof getIssuesFixPrompt;
    label?: string;
    size?: "xs" | "sm";
}) => {
    const { deepScan } = useFeatureFlags();
    const [state, setState] = useState<"idle" | "copying" | "copied">("idle");

    if (deepScan !== true) return null;

    const copy = async () => {
        setState("copying");
        let noneAvailable = false;
        try {
            const request = getPrompt(ids).then((result) => {
                if (!result.prompt) {
                    noneAvailable = true;
                    throw new Error("No readable findings");
                }
                return result;
            });
            if (
                typeof ClipboardItem !== "undefined" &&
                navigator.clipboard?.write
            ) {
                const blob = request.then(
                    ({ prompt }) => new Blob([prompt], { type: "text/plain" }),
                );
                // Start writing during the click and observe both failures even
                // if the browser denies access before the request finishes.
                const write = new Promise<void>((resolve) => {
                    resolve(
                        navigator.clipboard.write([
                            new ClipboardItem({ "text/plain": blob }),
                        ]),
                    );
                });
                await Promise.all([blob, write]);
            } else {
                const { prompt } = await request;
                if (!copySelectedText(prompt)) {
                    await navigator.clipboard.writeText(prompt);
                }
            }

            const { included, skipped } = await request;
            toast({
                variant: "success",
                title: `Fix prompt copied (${included.length} ${included.length === 1 ? "issue" : "issues"})`,
                description: [
                    "Paste it into your coding agent.",
                    skipped.length
                        ? `${skipped.length} left out: unknown, or in a repository you cannot read.`
                        : "",
                ]
                    .filter(Boolean)
                    .join(" "),
            });
            setState("copied");
            setTimeout(() => setState("idle"), 1500);
        } catch (error) {
            toast({
                variant: "danger",
                title: "We couldn't copy the fix prompt",
                description:
                    error instanceof FixPromptSelectionTooLarge
                        ? error.message
                        : noneAvailable
                          ? "None of these issues are available to copy."
                          : "Try again.",
            });
            setState("idle");
        }
    };

    return (
        <Button
            size={size}
            variant="helper"
            loading={state === "copying"}
            disabled={ids.length === 0}
            leftIcon={state === "copied" ? <CheckIcon /> : <CopyIcon />}
            onClick={copy}>
            {state === "copied" ? "Copied" : label}
        </Button>
    );
};
