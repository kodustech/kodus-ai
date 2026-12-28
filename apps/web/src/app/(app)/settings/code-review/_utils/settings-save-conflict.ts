import { BLOCKED_BEFORE_API_MESSAGE } from "src/core/utils/blocked-before-api";

/**
 * The custom agents and knowledge are saved as whole lists, so a save made
 * from a copy someone else replaced since would drop their changes. The
 * server sends, beside each scope's settings, the revision of each list it
 * read; a save of a list sends back the revision the edit started from, and
 * the server refuses it (409) if the list changed since.
 */

/** The server refused the save; nothing was written. */
export class CodeReviewSettingsConflictError extends Error {
    constructor() {
        super("The settings changed since this page loaded them.");
        this.name = "CodeReviewSettingsConflictError";
    }
}

/** The server refused the save as invalid; nothing was written. */
export class CodeReviewSettingsValidationError extends Error {
    constructor(readonly messages: string[]) {
        super(messages.join("; "));
        this.name = "CodeReviewSettingsValidationError";
    }
}

/** A firewall refused the save before the API; nothing was written. */
export class CodeReviewSettingsBlockedError extends Error {
    constructor() {
        super(BLOCKED_BEFORE_API_MESSAGE);
        this.name = "CodeReviewSettingsBlockedError";
    }
}

export const STALE_CUSTOM_AGENTS_MESSAGE =
    "Someone else changed these agents since you opened them. Reload the page to see their changes; your edits stay here until you leave, so copy what you need first.";

/** The toast text for a failed save that may have written the lists. */
export const customAgentsSaveErrorMessage = (
    error: unknown,
    fallback: string,
    /** The agents saved, to name the one a refusal is about. */
    agents?: ReadonlyArray<{ name: string }>,
) => {
    if (error instanceof CodeReviewSettingsConflictError) {
        return STALE_CUSTOM_AGENTS_MESSAGE;
    }
    if (error instanceof CodeReviewSettingsBlockedError) {
        return BLOCKED_BEFORE_API_MESSAGE;
    }
    // "configValue.customAgents.5.tools.astGrepConfig allows at most …": one
    // agent the server refuses fails the whole save, so the toast says which.
    // The server joins several refusals with ", " into one message, so each
    // is read on its own.
    const refused =
        error instanceof CodeReviewSettingsValidationError
            ? error.messages
                  .flatMap((message) =>
                      message.split(/,\s+(?=\S*customAgents\.\d+\.)/),
                  )
                  .flatMap((message) => {
                      const match = /customAgents\.(\d+)\.(.+)$/.exec(message);
                      if (!match) return [];
                      const index = Number(match[1]);
                      const name =
                          agents?.[index]?.name ?? `Agent ${index + 1}`;
                      return [`${name}: ${match[2]}`];
                  })
            : [];
    return refused.length ? refused.join(" · ") : fallback;
};

/**
 * The toast for a failed save. A refused stale save stays up until closed:
 * it says what to do next, and five seconds was too short to read it.
 */
export const customAgentsSaveErrorToast = (
    error: unknown,
    fallback: string,
    agents?: ReadonlyArray<{ name: string }>,
) => ({
    title: "Error",
    description: customAgentsSaveErrorMessage(error, fallback, agents),
    variant: "danger" as const,
    ...(error instanceof CodeReviewSettingsConflictError && {
        duration: Infinity,
    }),
});

/**
 * Logs a failed save. A refused stale save, or one a firewall refused before
 * the API, is an outcome the toast explains, not an error: logged as one, the
 * dev overlay counted it as an issue.
 */
export const logCustomAgentsSaveError = (
    message: string,
    error: unknown,
    /** Where the save was made; never the agents' content. */
    context?: object,
) => {
    const log =
        error instanceof CodeReviewSettingsConflictError ||
        error instanceof CodeReviewSettingsBlockedError
            ? console.warn
            : console.error;
    log(message, context ? { ...context, error } : error);
};

export type ExpectedCustomAgentsRevisions = {
    customAgents?: string;
    knowledge?: string;
};

export const LIST_REVISION_KEY = {
    customAgents: "customAgentsRevision",
    knowledge: "knowledgeRevision",
} as const;
export type RevisionedListField = keyof typeof LIST_REVISION_KEY;
const LIST_FIELDS = Object.keys(LIST_REVISION_KEY) as RevisionedListField[];

type ListNode = { revision?: string } | undefined;
type FormValues = object | undefined;

/**
 * The revision of the list on screen: the one its draft started from once
 * edited (kept on the field, so a refetch that keeps the draft keeps it too),
 * else the one the server sent with the list.
 */
export const loadedListRevision = (
    values: FormValues,
    field: RevisionedListField,
): string | undefined => {
    const record = values as Record<string, unknown> | undefined;
    return (
        (record?.[field] as ListNode)?.revision ??
        (record?.[LIST_REVISION_KEY[field]] as string | undefined)
    );
};

/** The revisions to send for the lists a save writes; none if it writes none. */
export const expectedCustomAgentsRevisions = (
    values: FormValues,
    changedConfig: object,
): ExpectedCustomAgentsRevisions | undefined => {
    const written = LIST_FIELDS.filter((field) => field in changedConfig);
    if (written.length === 0) return undefined;
    return Object.fromEntries(
        written.map((field) => [field, loadedListRevision(values, field)]),
    );
};

/** Once saved, the lists are no longer a draft of an older revision. */
export const withoutListRevisions = <T extends object>(values: T): T => {
    const next = { ...values } as Record<string, unknown>;
    for (const field of LIST_FIELDS) {
        const node = next[field];
        if (node && typeof node === "object" && "revision" in node) {
            const { revision: _revision, ...rest } = node as Record<
                string,
                unknown
            >;
            next[field] = rest;
        }
    }
    return next as T;
};

/** Bounded UI copy: validation messages may contain raw upstream input. */
export function reviewSettingsSaveErrorMessage(
    error: unknown,
): string | undefined {
    if (error instanceof CodeReviewSettingsConflictError)
        return "These settings changed. Reload the page before saving again.";
    if (error instanceof CodeReviewSettingsBlockedError)
        return BLOCKED_BEFORE_API_MESSAGE;
    if (error instanceof CodeReviewSettingsValidationError) {
        // The Ultra refusals are the API's own copy, never upstream input.
        const ultra = error.messages.find((m) => m.startsWith("Ultra review"));
        if (ultra) return ultra;
        return "Some review settings are invalid. Check your changes before saving again.";
    }
    return undefined;
}
