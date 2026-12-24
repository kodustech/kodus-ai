import { TASK_LABELS } from "../../byok/_utils";

/** Task labels + descriptions (the `LlmTask` set in libs/llm/byok-config.ts).
 *  A task is WHICH model the org picked — the config axis. `''` = unattributable. */
export const TASK_META: Record<string, { label: string; description: string }> =
    {
        "riskAssessment": {
            label: TASK_LABELS.riskAssessment,
            description:
                "Assessing PR risk for routing, approval and custom agents.",
        },
        "codeReview": {
            label: "Code Review",
            description:
                "The defect-finding review agents plus suggestion refinement and cross-file context — the model you set for Code Review.",
        },
        "codeReviewHeavy": {
            label: TASK_LABELS.codeReviewHeavy,
            description:
                "Heavy reviews: the main reviewer plus nine specialists — the model set for Heavy, or the organization default when unset.",
        },
        "kodyRulesReview": {
            label: "Kody Rules Review",
            description:
                "Enforcing your Kody Rules on the diff — the model set for Kody Rules Review, or the organization default when unset.",
        },
        "prSummary": {
            label: "PR Summary",
            description:
                "Writing the PR summary comment — the model set for PR Summary.",
        },
        "businessValidation": {
            label: "Business Validation",
            description:
                "The business-rules validation agent — the model set for Business Validation.",
        },
        "ruleGeneration": {
            label: TASK_LABELS.ruleGeneration,
            description:
                "Learning Kody Rules from PR history and feedback, and preparing each rule when it is created, synced or remembered: references, detectors, atoms, memories — the model set for Rule Generation, or the organization default when unset.",
        },
        "conversation": {
            label: "Conversation",
            description: "Answering your @kody replies in review threads.",
        },
        "customAgent": {
            label: TASK_LABELS.customAgent,
            description:
                "The review agents your team created. Each one reads the PRs its file patterns match, writes findings and verifies them — the model set for Custom Agents, or the one an agent pins.",
        },
        "securityScan": {
            label: TASK_LABELS.securityScan,
            description:
                "Deep scans of whole repositories: the map, the lenses, the finding records and the reproduction tests.",
        },
        "runtime": {
            label: TASK_LABELS.runtime,
            description:
                "The Kody Runtime agent planning and checking runs that test a pull request in a live environment — the model set for Kody Runtime.",
        },
        "": {
            label: "Unrouted",
            description:
                "Spend not attributable to a routing task — internal/system steps, or older runs recorded before per-task routing.",
        },
    };

/** The task a row is shown under: a known task, or "" (Unrouted). */
export const taskKeyOf = (task: string): string =>
    task in TASK_META ? task : "";
