import { clean } from "@libs/security-scan/domain/repository-checks";
import {
    FIX_PROMPT_MAX_SELECTION,
    FixPromptSelectionTooLarge,
    getIssuesFixPrompt,
    type IssuesFixPrompt,
} from "@services/issues/fetch";
import { queueItemsPrompt } from "@services/security-scans/queue-prompt";

import { repositoryKey } from "./repository-filter";
import type { SecurityRow } from "./security-rows";

/** Cloud issues belong to the team's accounts, not to a repository. */
const CLOUD = "cloud";
const CLOUD_NOTE =
    "These are settings of a cloud account, not of a repository. Do not change the account. If the code in the repository you have open defines the resource (Terraform, CloudFormation, a Dockerfile), fix it there. If it does not, list the steps for a person to do.";

const nameOf = ({ repository }: SecurityRow) =>
    repository
        ? ("fullName" in repository && repository.fullName) || repository.name
        : "";

/** Requests under way at once: a long list can cover many repositories. */
const AT_ONCE = 4;

/** The answers in the order of the items, at most AT_ONCE under way. */
async function inOrder<T, R>(items: T[], run: (item: T) => Promise<R>) {
    const out: R[] = [];
    let next = 0;
    await Promise.all(
        Array.from({ length: Math.min(AT_ONCE, items.length) }, async () => {
            while (next < items.length) {
                const at = next++;
                out[at] = await run(items[at]);
            }
        }),
    );
    return out;
}

/**
 * One prompt for the rows given, whatever found them. A coding agent works
 * on one checkout, so each repository is a part of its own and the prompt
 * says to do only the part that is open; cloud comes last, apart.
 */
export async function rowsFixPrompt(
    rows: SecurityRow[],
): Promise<IssuesFixPrompt> {
    if (rows.length > FIX_PROMPT_MAX_SELECTION)
        throw new FixPromptSelectionTooLarge(rows.length);
    const groups = new Map<string, SecurityRow[]>();
    for (const row of rows) {
        const key = row.repository ? repositoryKey(row.repository) : CLOUD;
        groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    const cloud = groups.get(CLOUD);
    groups.delete(CLOUD);
    if (cloud) groups.set(CLOUD, cloud);

    const parts = await inOrder([...groups], async ([key, group]) => {
        const ids = group.flatMap((r) => r.item.issueId ?? []);
        const items = group.filter((r) => !r.item.issueId);
        const code = ids.length
            ? await getIssuesFixPrompt(ids)
            : { prompt: "", included: [], skipped: [] };
        const name = key === CLOUD ? "" : nameOf(group[0]);
        return {
            title: name ? `Repository ${clean(name, 200)}` : "Cloud accounts",
            included: [...code.included, ...items.map((r) => r.id)],
            skipped: code.skipped,
            text: [
                key === CLOUD && CLOUD_NOTE,
                code.prompt,
                items.length > 0 &&
                    queueItemsPrompt(
                        items.map((r) => r.item),
                        name,
                    ),
            ]
                .filter(Boolean)
                .join("\n\n---\n\n"),
        };
    });
    const kept = parts.filter((p) => p.included.length > 0);
    return {
        prompt:
            kept.length > 1
                ? [
                      `The issues below are in ${kept.length} parts: one per repository${cloud ? ", and the cloud accounts last" : ""}. Check which repository you have open and work only on its part${cloud ? " and on the cloud part" : ""}. Leave the others, and say at the end which ones you left.`,
                      ...kept.map((p) => `# ${p.title}\n\n${p.text}`),
                  ].join("\n\n---\n\n")
                : (kept[0]?.text ?? ""),
        included: kept.flatMap((p) => p.included),
        skipped: parts.flatMap((p) => p.skipped),
    };
}
