import type { SeverityLevel } from "src/core/types";
import { axiosAuthorized } from "src/core/utils/axios";
import { pathToApiUrl } from "src/core/utils/helpers";

import type { IssueStatus } from "./types";

export const changeIssueParameter = async ({
    id,
    field,
    value,
}: { id: string } & (
    | {
          field: "label";
          value: "security";
      }
    | {
          field: "severity";
          value: SeverityLevel;
      }
    | {
          field: "status";
          value: IssueStatus;
      }
)) => {
    return axiosAuthorized.patch(pathToApiUrl(`/issues/${id}`), {
        field,
        value,
    });
};

export type IssuesFixPrompt = {
    /** Empty when none of the issues could be included. */
    prompt: string;
    included: string[];
    /** Unknown, or in a repository the caller cannot read. */
    skipped: string[];
};

type FixPromptBatch = IssuesFixPrompt & {
    facts?: { anyTest: boolean; repositories: string[] };
    header?: string;
};

const FIX_PROMPT_BATCH_SIZE = 25;
/**
 * The most findings one copied prompt holds: past it a coding agent loses the
 * thread (the reason the API caps a request at 25), so a larger selection is
 * refused with a message instead of copied.
 */
export const FIX_PROMPT_MAX_SELECTION = 100;

export class FixPromptSelectionTooLarge extends Error {
    constructor(readonly count: number) {
        super(
            `Select at most ${FIX_PROMPT_MAX_SELECTION} findings to copy (${count} selected). Narrow the filters, or copy them in parts.`,
        );
        this.name = "FixPromptSelectionTooLarge";
    }
}

export const getIssuesFixPrompt = async (
    ids: string[],
): Promise<IssuesFixPrompt> => {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length > FIX_PROMPT_MAX_SELECTION) {
        throw new FixPromptSelectionTooLarge(uniqueIds.length);
    }
    if (uniqueIds.length <= FIX_PROMPT_BATCH_SIZE) {
        const { data } = await axiosAuthorized.post<{ data: IssuesFixPrompt }>(
            pathToApiUrl("/issues/fix-prompt"),
            { ids: uniqueIds },
        );
        return data;
    }
    // Whole sections in batches of 25; the server writes the one header for
    // the whole selection with the last batch, from what the earlier carried.
    const included: string[] = [];
    const skipped: string[] = [];
    const sections: string[] = [];
    let anyTest = false;
    const repositories = new Set<string>();
    let header = "";
    for (
        let offset = 0;
        offset < uniqueIds.length;
        offset += FIX_PROMPT_BATCH_SIZE
    ) {
        const batch = uniqueIds.slice(offset, offset + FIX_PROMPT_BATCH_SIZE);
        const last = offset + FIX_PROMPT_BATCH_SIZE >= uniqueIds.length;
        const response: { data: FixPromptBatch } = await axiosAuthorized.post<{
            data: FixPromptBatch;
        }>(pathToApiUrl("/issues/fix-prompt"), {
            ids: batch,
            remediationSections: true,
            ...(last && {
                header: {
                    included: included.length,
                    anyTest,
                    repositories: [...repositories],
                },
            }),
        });
        const data = response.data;
        included.push(...data.included);
        skipped.push(...data.skipped);
        if (data.prompt) sections.push(data.prompt);
        anyTest ||= !!data.facts?.anyTest;
        data.facts?.repositories.forEach((r: string) => repositories.add(r));
        if (last) header = data.header ?? "";
    }
    if (!included.length) return { prompt: "", included, skipped };
    return {
        prompt: [header, ...sections].filter(Boolean).join("\n\n---\n\n"),
        included,
        skipped,
    };
};
