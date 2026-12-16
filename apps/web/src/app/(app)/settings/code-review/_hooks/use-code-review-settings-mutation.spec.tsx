/** @jest-environment jsdom */
import {
    QueryClient,
    QueryClientProvider,
    QueryObserver,
} from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { useForm } from "react-hook-form";

import {
    CodeReviewSettingsBlockedError,
    CodeReviewSettingsConflictError,
    CodeReviewSettingsValidationError,
} from "../_utils/settings-save-conflict";
import { useCodeReviewSettingsMutation } from "./use-code-review-settings-mutation";

const createOrUpdateCodeReviewParameter = jest.fn();

jest.mock("@services/parameters/fetch", () => ({
    createOrUpdateCodeReviewParameter: (...args: unknown[]) =>
        createOrUpdateCodeReviewParameter(...args),
}));

jest.mock("@services/parameters", () => ({
    PARAMETERS_PATHS: {
        GET_CODE_REVIEW_PARAMETER: "code-review-parameter",
        CODE_REVIEW_SCOPES: "code-review-scopes",
        GET_BY_KEY: "by-key",
    },
}));

jest.mock("src/core/utils/reactQuery", () => ({
    generateQueryKey: (path: string, options?: unknown) => [path, options],
}));

const loaded = {
    customAgents: {
        value: [{ id: "ledger", name: "Ledger reviewer" }],
        level: "repository",
    },
    automatedReviewActive: { value: true, level: "repository" },
    customAgentsRevision: "agents-r1",
    knowledgeRevision: "knowledge-r1",
};

const setup = (client = new QueryClient(), initial: any = loaded) => {
    const { result } = renderHook(
        () => {
            const form = useForm<any>({ defaultValues: initial });
            const mutation = useCodeReviewSettingsMutation({
                teamId: "team-1",
                repositoryId: "repo-1",
                form,
            });
            return { form, ...mutation };
        },
        {
            wrapper: ({ children }) => (
                <QueryClientProvider client={client}>
                    {children}
                </QueryClientProvider>
            ),
        },
    );
    return result;
};

// An edited list carries the revision its draft started from.
const draft = {
    ...loaded,
    customAgents: {
        value: [{ id: "ledger", name: "Edited here" }],
        level: "repository",
        revision: "agents-r1",
    },
};

const sentOptions = () => createOrUpdateCodeReviewParameter.mock.calls[0][5];

describe("useCodeReviewSettingsMutation — stale custom agents", () => {
    beforeEach(() => createOrUpdateCodeReviewParameter.mockReset());

    it("sends the revision of each list the save writes", async () => {
        createOrUpdateCodeReviewParameter.mockResolvedValue(true);
        const result = setup();

        await act(async () => {
            await result.current.saveSettings(draft as any);
        });

        expect(createOrUpdateCodeReviewParameter.mock.calls[0][0]).toEqual({
            customAgents: draft.customAgents.value,
        });
        expect(sentOptions()).toEqual({
            expectedRevisions: { customAgents: "agents-r1" },
        });
    });

    it("sends no revision when the save writes no list", async () => {
        createOrUpdateCodeReviewParameter.mockResolvedValue(true);
        const result = setup();

        await act(async () => {
            await result.current.saveSettings({
                ...loaded,
                automatedReviewActive: { value: false, level: "repository" },
            } as any);
        });

        expect(createOrUpdateCodeReviewParameter.mock.calls[0][0]).toEqual({
            automatedReviewActive: false,
        });
        // Called exactly as before the revision check: no extra arguments.
        expect(createOrUpdateCodeReviewParameter.mock.calls[0]).toHaveLength(4);
    });

    it("sends restore intent separately from an explicit false or empty reset", async () => {
        createOrUpdateCodeReviewParameter.mockResolvedValue(true);
        const initial = {
            ...loaded,
            humanReviewLabelEnabled: {
                value: true,
                level: "repository",
                overriddenValue: false,
            },
            humanReviewLabelName: {
                value: "local",
                level: "repository",
                overriddenValue: "global-ready",
            },
            riskAssessmentActive: {
                value: true,
                level: "repository",
                overriddenValue: false,
            },
            riskCriteria: {
                value: [{ id: "access" }],
                level: "repository",
                overriddenValue: [],
            },
            approvalPolicies: {
                value: [{ id: "docs" }],
                level: "repository",
                overriddenValue: [],
            },
        };
        const result = setup(new QueryClient(), initial);
        await act(async () => {
            await result.current.saveSettings({
                ...initial,
                humanReviewLabelEnabled: { value: false, level: "global" },
                humanReviewLabelName: {
                    value: "global-ready",
                    level: "global",
                },
                riskAssessmentActive: { value: false, level: "global" },
                riskCriteria: { value: [], level: "global" },
                approvalPolicies: { value: [], level: "global" },
            } as any);
        });
        expect(sentOptions()).toEqual({
            inheritFields: [
                "riskAssessmentActive",
                "riskCriteria",
                "approvalPolicies",
                "humanReviewLabelEnabled",
                "humanReviewLabelName",
            ],
        });
    });

    it("keeps an edit made after Undo as an explicit override", async () => {
        createOrUpdateCodeReviewParameter.mockResolvedValue(true);
        const initial = {
            ...loaded,
            riskAssessmentActive: {
                value: true,
                level: "repository",
                overriddenValue: false,
            },
        };
        const result = setup(new QueryClient(), initial);
        await act(async () => {
            await result.current.saveSettings({
                ...initial,
                riskAssessmentActive: {
                    ...initial.riskAssessmentActive,
                    value: true,
                    level: "global",
                },
            } as any);
        });
        expect(sentOptions()).toBeUndefined();
        expect(createOrUpdateCodeReviewParameter.mock.calls[0][0]).toEqual({
            riskAssessmentActive: true,
        });
    });

    it("throws a conflict on 409 and keeps the edits unsaved", async () => {
        createOrUpdateCodeReviewParameter.mockResolvedValue({ error: 409 });
        const result = setup();

        let thrown: unknown;
        await act(async () => {
            try {
                await result.current.saveSettings(draft as any);
            } catch (error) {
                thrown = error;
            }
        });

        expect(thrown).toBeInstanceOf(CodeReviewSettingsConflictError);
        // Not reset to the draft: the edits still count as unsaved.
        expect(result.current.form.control._defaultValues.customAgents).toEqual(
            loaded.customAgents,
        );
    });

    it("throws what the server refused on 400, so the toast can name it", async () => {
        createOrUpdateCodeReviewParameter.mockResolvedValue({
            error: 400,
            messages: [
                "configValue.customAgents.0.tools.astGrepConfig allows at most 64000 bytes",
            ],
        });
        const result = setup();

        let thrown: unknown;
        await act(async () => {
            try {
                await result.current.saveSettings(draft as any);
            } catch (error) {
                thrown = error;
            }
        });

        expect(thrown).toBeInstanceOf(CodeReviewSettingsValidationError);
        expect((thrown as CodeReviewSettingsValidationError).messages).toEqual([
            "configValue.customAgents.0.tools.astGrepConfig allows at most 64000 bytes",
        ]);
    });

    it("throws a firewall refusal when the 403 never reached the API", async () => {
        createOrUpdateCodeReviewParameter.mockResolvedValue({
            error: 403,
            messages: undefined,
            blocked: true,
        });
        const result = setup();

        let thrown: unknown;
        await act(async () => {
            try {
                await result.current.saveSettings(draft as any);
            } catch (error) {
                thrown = error;
            }
        });

        expect(thrown).toBeInstanceOf(CodeReviewSettingsBlockedError);
        expect(result.current.form.control._defaultValues.customAgents).toEqual(
            loaded.customAgents,
        );
    });

    it("keeps the generic error for a 403 the API answered", async () => {
        createOrUpdateCodeReviewParameter.mockResolvedValue({
            error: 403,
            messages: "Forbidden resource",
            blocked: false,
        });
        const result = setup();

        await expect(
            result.current.saveSettings(draft as any),
        ).rejects.not.toBeInstanceOf(CodeReviewSettingsBlockedError);
    });

    it("keeps the generic error for any other failure", async () => {
        createOrUpdateCodeReviewParameter.mockResolvedValue({ error: 500 });
        const result = setup();

        await expect(
            result.current.saveSettings(draft as any),
        ).rejects.not.toBeInstanceOf(CodeReviewSettingsConflictError);
    });

    it("drops the draft revision from the saved values", async () => {
        createOrUpdateCodeReviewParameter.mockResolvedValue(true);
        const result = setup();

        await act(async () => {
            await result.current.saveSettings(draft as any);
        });

        const saved = result.current.form.control._defaultValues.customAgents;
        expect(saved.value).toEqual(draft.customAgents.value);
        expect(saved).not.toHaveProperty("revision");
    });

    it("resolves a save of the lists only once the config is read again", async () => {
        createOrUpdateCodeReviewParameter.mockResolvedValue(true);
        const client = new QueryClient();
        let releaseRefetch: () => void = () => undefined;
        // The settings shell's query, active while the page is open.
        let fetches = 0;
        const observer = new QueryObserver(client, {
            queryKey: [
                "code-review-parameter",
                { params: { teamId: "team-1" } },
            ],
            queryFn: () =>
                ++fetches === 1
                    ? Promise.resolve({})
                    : new Promise((resolve) => {
                          releaseRefetch = () => resolve({});
                      }),
        });
        const unsubscribe = observer.subscribe(() => undefined);
        await act(async () => {});
        const result = setup(client);

        let settled = false;
        let pending: Promise<unknown> = Promise.resolve();
        await act(async () => {
            pending = result.current
                .saveSettings(draft as any)
                .then(() => (settled = true));
        });
        expect(settled).toBe(false);

        await act(async () => {
            releaseRefetch();
            await pending;
        });
        expect(settled).toBe(true);
        unsubscribe();
    });
});
